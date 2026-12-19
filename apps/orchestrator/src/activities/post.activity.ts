import { Injectable } from '@nestjs/common';
import {
  Activity,
  ActivityMethod,
  TemporalService,
} from 'nestjs-temporal-core';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';
import {
  LATE_POST_ERROR,
  LATE_POST_HOURS,
  MISSING_POSTS_DAYS,
} from '@gitroom/nestjs-libraries/database/prisma/posts/posts.repository';
import {
  NotificationService,
  NotificationType,
} from '@gitroom/nestjs-libraries/database/prisma/notifications/notification.service';
import { Integration, Post, State } from '@prisma/client';
import { stripHtmlValidation } from '@gitroom/helpers/utils/strip.html.validation';
import { IntegrationManager } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import { AuthTokenDetails } from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import {
  RefreshIntegrationService,
  RefreshLater,
} from '@gitroom/nestjs-libraries/integrations/refresh.integration.service';
import { timer } from '@gitroom/helpers/utils/timer';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { WebhooksService } from '@gitroom/nestjs-libraries/database/prisma/webhooks/webhooks.service';
import { getSsrfSafeDispatcher } from '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher';
import { Context } from '@temporalio/activity';
import { groupBy, partition, uniq } from 'lodash';
import { WorkflowExecutionDescription } from '@temporalio/client';
import { TypedSearchAttributes } from '@temporalio/common';
import {
  organizationId,
  postId as postIdSearchParam,
} from '@gitroom/nestjs-libraries/temporal/temporal.search.attribute';
import { SubscriptionService } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import {
  setHeartbeatDetails,
  withHeartbeat,
} from '@gitroom/nestjs-libraries/temporal/temporal.heartbeat';
import {
  BadBody,
  Disconnect,
  PublishedWithError,
  RefreshToken,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';

// Drops fields the workflow and downstream activities never read — biggest wins are `error` (grows per retry) and `childrenPost` (Prisma side-loads it on every recursive row).
function slimPost(post: any) {
  if (!post) return post;
  const {
    error,
    childrenPost,
    tags,
    description,
    title,
    submittedForOrderId,
    submittedForOrganizationId,
    submittedForOrder,
    submittedForOrganization,
    lastMessageId,
    parentPostId,
    approvedSubmitForOrder,
    deletedAt,
    createdAt,
    updatedAt,
    payoutProblems,
    comments,
    errors,
    ...rest
  } = post;
  return rest;
}

// A genuinely missed occurrence (dead workflow) is only recovered by the
// missing-posts sweep, which runs every hour - so anything later than the
// sweep period plus retry margin is a stale anchor, not a missed publish.
const REANCHOR_GRACE_MS = 2 * 60 * 60 * 1000;

// A repeat post keeps its original anchor publishDate forever (updatePost only
// flips the state, the calendar expands occurrences virtually). If the workflow
// gets that raw past date, any (re)start - an accidental edit resetting the
// state to QUEUE, or a missing-posts sweep poke - sleeps 0 and publishes
// instantly, machine-gunning the channel. Roll the returned date forward to the
// next occurrence on the anchor grid instead, so fresh starts wait for the next
// real occurrence. Only for the initial QUEUE run: repeat chain children
// (postNow) run against a PUBLISHED post and must keep publishing immediately.
// Occurrences missed within the grace window still catch up and post.
function reanchorInterval(post: any) {
  if (!post?.intervalInDays || post.state !== State.QUEUE) {
    return post;
  }

  const interval = post.intervalInDays * 24 * 60 * 60 * 1000;
  const late = Date.now() - new Date(post.publishDate).getTime();
  if (late <= REANCHOR_GRACE_MS) {
    return post;
  }

  const next =
    new Date(post.publishDate).getTime() +
    Math.ceil(late / interval) * interval;

  return { ...post, publishDate: new Date(next) };
}

// The missing-posts sweep starts a waiting post again every hour (a platform
// that cannot renew the access of a channel, see RefreshLater). Tell the user
// after a few hours, and give up after two days (LATE_POST_HOURS).
const HOUR_MS = 60 * 60 * 1000;
const LATE_NOTICE_MS = 3 * HOUR_MS;
// A run that is still open after this is stuck. Well before MISSING_POSTS_DAYS,
// when the sweep stops looking at the post. A younger run is not: the user can
// have queued the late post again.
const STUCK_POST_HOURS = 60;
const STUCK_RUN_HOURS = 6;

// missingPostWorkflow gives the search this many attempts of 10 minutes
const SEARCH_ATTEMPTS = 3;
const SEARCH_TIMEOUT_MS = 8 * 60 * 1000;
const NOTICE_TIMEOUT_MS = 10 * 1000;

// A Redis command waits for as long as Redis is down
async function inTime<T>(call: Promise<T>, limit: number): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      call,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error(`No answer within ${limit / 1000} seconds`)),
          limit
        );
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

type LatePost = Awaited<
  ReturnType<PostsService['searchForMissingThreeHoursPosts']>
>[number];

// The date of a repeating post is the one of its first run and says nothing
// about how late it is, see reanchorInterval
function lateBy(post: LatePost) {
  return post.intervalInDays
    ? 0
    : Date.now() - new Date(post.publishDate).getTime();
}

// The workflows give refreshTokenWithCause this many attempts, then the run ends
const REFRESH_ATTEMPTS = 3;

// The error types that end a run of the post workflow. Any other one is tried
// again, and ends as a text once the attempts are used up.
const FINAL_ERRORS = ['bad_body', 'refresh_token', RefreshLater.name];

@Injectable()
@Activity()
export class PostActivity {
  constructor(
    private _postService: PostsService,
    private _notificationService: NotificationService,
    private _integrationManager: IntegrationManager,
    private _integrationService: IntegrationService,
    private _refreshIntegrationService: RefreshIntegrationService,
    private _webhookService: WebhooksService,
    private _temporalService: TemporalService,
    private _subscriptionService: SubscriptionService
  ) {}

  @ActivityMethod()
  async getIntegrationById(orgId: string, id: string) {
    return this._integrationService.getIntegrationById(orgId, id);
  }

  // The last attempt never fails, so that missingPostWorkflow goes on
  @ActivityMethod()
  async searchForMissingThreeHoursPosts() {
    try {
      await inTime(
        this.startMissingPosts(Date.now() + SEARCH_TIMEOUT_MS),
        SEARCH_TIMEOUT_MS
      );
    } catch (err) {
      if (Context.current().info.attempt < SEARCH_ATTEMPTS) {
        throw err;
      }
      console.error('Could not search for all the missing posts:', err);
    }
  }

  private async startMissingPosts(until: number) {
    const posts = await this._postService.searchForMissingThreeHoursPosts();
    let problem: unknown;

    // one post must not keep the sweep from the others
    const forEach = async (
      list: LatePost[],
      action: (post: LatePost) => Promise<void>
    ) => {
      for (const post of list) {
        // this attempt was given up, the next one starts over
        if (Date.now() >= until) {
          break;
        }
        try {
          await action(post);
        } catch (err) {
          console.error(`Could not handle the missing post ${post.id}:`, err);
          problem = err;
        }
      }
    };

    const [tooLate, waiting] = partition(
      posts,
      (post) => lateBy(post) >= LATE_POST_HOURS * HOUR_MS
    );

    // all of them first: what follows needs Redis, and can take long without it
    const started: LatePost[] = [];
    await forEach(waiting, async (post) => {
      if (await this.isStillWaiting(post)) {
        await this.startMissingPost(post);
        started.push(post);
      }
    });

    try {
      for (const post of started) {
        if (lateBy(post) >= LATE_NOTICE_MS) {
          await inTime(this.informLatePost(post), NOTICE_TIMEOUT_MS);
        }
        if (post.intervalInDays) {
          await inTime(this.informSkippedRepeat(post), NOTICE_TIMEOUT_MS);
        }
      }
    } catch (err) {
      // the next ones would wait too, the search in an hour tries them again
      console.error('Could not inform about all the late posts:', err);
    }

    for (const list of Object.values(
      groupBy(tooLate, ({ integration }) => integration.id)
    )) {
      const errors: string[] = [];
      await forEach(list, async (post) => {
        const error = await this.failLatePost(post);
        if (error) {
          errors.push(error);
        }
      });
      if (errors.length) {
        await this.informFailedPosts(list[0], errors);
      }
    }

    if (problem) {
      throw problem;
    }
  }

  // The list can be long: the post may have been published, or moved to another
  // date, since it was loaded
  private async isStillWaiting(post: LatePost) {
    const current = await this._postService.getPostState(post.id);
    return (
      current?.state === 'QUEUE' &&
      new Date(current.publishDate).getTime() ===
        new Date(post.publishDate).getTime()
    );
  }

  private async startMissingPost(post: LatePost) {
    await this._temporalService.client
      .getRawClient()
      .workflow.signalWithStart('postWorkflowV113', {
        workflowId: `post_${post.id}`,
        taskQueue: 'main',
        signal: 'poke',
        workflowIdConflictPolicy: 'USE_EXISTING',
        signalArgs: [],
        args: [
          {
            taskQueue: post.integration.providerIdentifier
              .split('-')[0]
              .toLowerCase(),
            postId: post.id,
            organizationId: post.organizationId,
          },
        ],
        typedSearchAttributes: new TypedSearchAttributes([
          {
            key: postIdSearchParam,
            value: post.id,
          },
          {
            key: organizationId,
            value: post.organizationId,
          },
        ]),
      });
  }

  // A failed notice must not keep the sweep from the other posts
  private async informLatePost(post: LatePost) {
    const { id, name, providerIdentifier } = post.integration;
    try {
      // without a reason the post is only late (the server was down, or its run
      // is still in line) and was just started
      const reason = await this._postService.getWaitingReason(id);
      if (
        !reason ||
        !(await this._postService.firstNotice(`late:${id}`, 24 * 60 * 60))
      ) {
        return;
      }

      await this._notificationService.inAppNotification(
        post.organizationId,
        `Your posts to ${providerIdentifier} for ${name} are waiting`,
        `Your posts to ${providerIdentifier} for ${name} are waiting: ${reason}. We try again every hour. A post that still waits after two days is marked as failed.`,
        true,
        false,
        'info'
      );
    } catch (err) {
      console.error(`Could not inform about the late post ${post.id}:`, err);
    }
  }

  // The first run of a repeating post that could not publish within
  // REANCHOR_GRACE_MS waits for its next date, see reanchorInterval
  private async informSkippedRepeat(post: LatePost) {
    const first = new Date(post.publishDate).getTime();
    if (
      // an older date means that it was moved to a new first date
      new Date(post.publishedAt || 0).getTime() >= first ||
      // made with a date in the past: it never had to go out on that date
      new Date(post.createdAt).getTime() > first ||
      Date.now() - first < LATE_NOTICE_MS
    ) {
      return;
    }

    const { id, name, providerIdentifier } = post.integration;
    try {
      // a run from before that moment does not wait for the next date, it still
      // publishes the first one
      const { startTime } = await this._temporalService.client
        .getRawClient()
        .workflow.getHandle(`post_${post.id}`)
        .describe();
      if (
        startTime.getTime() <= first + REANCHOR_GRACE_MS ||
        !(await this._postService.firstNotice(
          `skipped:${post.id}:${first}`,
          MISSING_POSTS_DAYS * 24 * 60 * 60
        ))
      ) {
        return;
      }

      const reason = await this._postService.getWaitingReason(id);
      const next = reanchorInterval({ ...post, state: 'QUEUE' }).publishDate;
      await this._notificationService.inAppNotification(
        post.organizationId,
        `Your repeating post to ${providerIdentifier} for ${name} missed its first date`,
        `Your repeating post to ${providerIdentifier} for ${name} could not be published on its first date${
          reason ? `: ${reason}` : ''
        }. It will be posted on its next date, ${next.toUTCString()}.`,
        true,
        false,
        'info'
      );
    } catch (err) {
      console.error(`Could not inform about the skipped post ${post.id}:`, err);
    }
  }

  // Returns the error of a post that was given up
  private async failLatePost(post: LatePost) {
    const waiting = await inTime(
      this._postService.getWaitingReason(post.integration.id),
      NOTICE_TIMEOUT_MS
    );

    const { workflow } = this._temporalService.client.getRawClient();
    let run: WorkflowExecutionDescription | undefined;
    try {
      run = await workflow.getHandle(`post_${post.id}`).describe();
    } catch (err) {
      if ((err as Error)?.name !== 'WorkflowNotFoundError') {
        throw err;
      }
    }

    // after the run was read: a post that is moved from now on gets another run
    if (!(await this.isStillWaiting(post))) {
      return;
    }

    if (run?.status.name === 'RUNNING') {
      // an open run can still publish the post, look again in the next hour
      if (
        lateBy(post) < STUCK_POST_HOURS * HOUR_MS ||
        Date.now() - run.startTime.getTime() < STUCK_RUN_HOURS * HOUR_MS
      ) {
        return;
      }
      // it is stuck, and the sweep soon stops looking at the post: end it, so it
      // does not try again after the user was told that the post failed
      await workflow
        .getHandle(`post_${post.id}`, run.runId)
        .terminate('The post was given up');
    }

    // terminated: also by an attempt that could not save the error afterwards
    const reason = ['RUNNING', 'TERMINATED'].includes(run?.status.name)
      ? 'its last try did not finish, it may already be published'
      : waiting;
    const error = `${LATE_POST_ERROR}${reason ? `: ${reason}` : ''}`;

    await this._postService.changeState(
      post.id,
      'ERROR',
      error,
      post,
      post.publishDate
    );
    return error;
  }

  // One notice for each channel, however many of its posts were given up
  private async informFailedPosts(post: LatePost, errors: string[]) {
    const { id, name, providerIdentifier } = post.integration;
    const posts = errors.length > 1 ? `${errors.length} posts` : 'your post';
    try {
      await this._notificationService.inAppNotification(
        post.organizationId,
        `We couldn't publish ${posts} to ${providerIdentifier} for ${name}`,
        `We couldn't publish ${posts} to ${providerIdentifier} for ${name}. ${uniq(
          errors
        ).join(
          '. '
        )}. Please check the channel first, and only schedule again what is not there.`,
        true,
        false,
        'fail'
      );
    } catch (err) {
      console.error(
        `Could not inform about the failed posts of integration ${id}:`,
        err
      );
    }
  }

  // Every run of a repeating post plans the next one when it is done: a run that
  // ends with an error ends the repetition too.
  private async informRepeatStopped(post: {
    id: string;
    organizationId: string;
    intervalInDays?: number | null;
    integration?: { name: string; providerIdentifier: string } | null;
  }) {
    if (
      !post?.intervalInDays ||
      !(await this._postService.firstNotice(`repeat:${post.id}`, 60 * 60))
    ) {
      return;
    }

    const { name, providerIdentifier } = post.integration || {};
    await this._notificationService.inAppNotification(
      post.organizationId,
      `Your repeating post to ${providerIdentifier} for ${name} has stopped`,
      `Your repeating post to ${providerIdentifier} for ${name} has stopped: its last run did not finish, so it will not be posted again. Please check the account and schedule the post again.`,
      true,
      false,
      'fail'
    );
  }

  // true when it is the first post of its channel with a note
  @ActivityMethod()
  async setPostNote(id: string, note: string) {
    return this._postService.setNote(id, note);
  }

  @ActivityMethod()
  async updatePost(id: string, postId: string, releaseURL: string) {
    await this._postService.updatePost(id, postId, releaseURL);
  }

  @ActivityMethod()
  async getPost(orgId: string, postId: string) {
    if (process.env.STRIPE_SECRET_KEY) {
      const subscription = await this._subscriptionService.getSubscription(
        orgId
      );
      if (!subscription) {
        return false;
      }
    }
    const post = await this._postService.getPostById(postId, orgId);
    if (post.deletedAt) {
      return false;
    }

    return reanchorInterval(post);
  }

  @ActivityMethod()
  async getPostsList(orgId: string, postId: string) {
    if (process.env.STRIPE_SECRET_KEY) {
      const subscription = await this._subscriptionService.getSubscription(
        orgId
      );
      if (!subscription) {
        return [];
      }
    }

    const getPosts = await this._postService.getPostsRecursively(
      postId,
      true,
      orgId
    );
    if (!getPosts || getPosts.length === 0 || getPosts[0].parentPostId) {
      return [];
    }

    // only the root drives the pre-publish sleep and the repeat schedule,
    // the rest are comments
    const [root, ...comments] = getPosts.map(slimPost);
    return [reanchorInterval(root), ...comments];
  }

  @ActivityMethod()
  async isCommentable(integration: Integration) {
    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    return !!getIntegration.comment;
  }

  @ActivityMethod()
  async postComment(
    postId: string,
    lastPostId: string | undefined,
    integration: Integration,
    posts: Post[]
  ) {
    integration = await this._integrationService.decryptTokens(integration);

    // kept only for in-flight postWorkflowV108 runs, which set a
    // heartbeatTimeout on this activity - removing the sender would kill
    // them. Under V109+ (no heartbeatTimeout) this is a no-op and can be
    // dropped once all V108 executions have drained
    return withHeartbeat(() =>
      this.handleDisconnect(integration, async () => {
        const getIntegration = this._integrationManager.getSocialIntegration(
          integration.providerIdentifier
        );

        const newPosts = await this._postService.updateTags(
          integration.organizationId,
          posts
        );

        return getIntegration.comment(
          integration.internalId,
          postId,
          lastPostId,
          integration.token,
          await Promise.all(
            (newPosts || []).map(async (p) => ({
              id: p.id,
              message: stripHtmlValidation(
                getIntegration.editor,
                p.content,
                true,
                false,
                !/<\/?[a-z][\s\S]*>/i.test(p.content),
                getIntegration.mentionFormat
              ),
              settings: JSON.parse(p.settings || '{}'),
              media: await this._postService.updateMedia(
                p.id,
                JSON.parse(p.image || '[]'),
                getIntegration?.convertToJPEG || false
              ),
            }))
          ),
          integration
        );
      })
    );
  }

  @ActivityMethod()
  async postSocial(integration: Integration, posts: Post[]) {
    return this.postSocialInternal(integration, posts, false);
  }

  // Used by postWorkflowV106 and up: providers that implement `postPending`
  // return a `pending` response the workflow resolves via checkPostStatus /
  // finalizePost. Older workflow versions keep calling `postSocial` and get
  // the old blocking behavior.
  @ActivityMethod()
  async postSocialPending(integration: Integration, posts: Post[]) {
    return this.postSocialInternal(integration, posts, true);
  }

  // For the providers with refreshRepeat: a token the platform rejects on the
  // finalize call means nothing was published, so the token is refreshed and
  // the call runs once more here, inside the activity. The workflows - frozen
  // once on main - refresh the token as well, but then go back to
  // checkPostStatus first, where a provider that arms and confirms its create
  // finds its own confirmed attempt and stops with a "may have already
  // published" warning for a post that was never created. When the token
  // cannot be refreshed the error goes to the workflow like before.
  private async refreshAndRepeat<T>(
    integration: Integration,
    func: (integration: Integration) => Promise<T>
  ): Promise<T> {
    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    try {
      return await func(integration);
    } catch (err) {
      if (!(err instanceof RefreshToken) || !getIntegration.refreshRepeat) {
        throw err;
      }

      setHeartbeatDetails(`${integration.providerIdentifier}: refresh token`);
      const refresh = await this._refreshIntegrationService
        .refresh(integration, err.message || '')
        .catch(() => false as const);
      if (!refresh || !refresh.accessToken) {
        throw err;
      }

      if (getIntegration.refreshWait) {
        await timer(10000);
      }

      return func({
        ...integration,
        token: refresh.accessToken,
        refreshToken: refresh.refreshToken || integration.refreshToken,
      });
    }
  }

  // A Disconnect error means the platform will keep rejecting this channel no
  // matter how many token refreshes (e.g. TikTok's daily active user cap):
  // mark the channel as needing a re-connect and notify the user, then rethrow
  // as BadBody so every workflow version - frozen once on main - treats it as
  // a terminal error without needing a new workflow.
  private async handleDisconnect<T>(
    integration: Integration,
    func: () => Promise<T>
  ): Promise<T> {
    try {
      return await func();
    } catch (err) {
      if (err instanceof Disconnect) {
        try {
          await this._integrationService.disconnectChannel(
            integration.organizationId,
            integration,
            err.message
          );
        } catch (e) {
          /**empty**/
        }

        throw new BadBody(
          integration.providerIdentifier,
          JSON.stringify({}),
          Buffer.from('{}'),
          err.message
        );
      }

      // The post is live but a follow-up mutation failed: keep its platform
      // id / URL on the post, then fail it as BadBody like any other error.
      if (err instanceof PublishedWithError) {
        try {
          await this._postService.updateResolvedRelease(
            err.postDbId,
            integration.organizationId,
            err.releaseId,
            err.releaseURL
          );
        } catch (e) {
          /**empty**/
        }

        throw new BadBody(
          integration.providerIdentifier,
          JSON.stringify({}),
          Buffer.from('{}'),
          err.message
        );
      }

      throw err;
    }
  }

  private async postSocialInternal(
    integration: Integration,
    posts: Post[],
    allowPending: boolean
  ) {
    // The channel still holds the account id of the login step: no page was
    // selected, so the platform would reject the post. Thrown as BadBody so
    // every workflow version - frozen once on main - fails the post with this
    // message without needing a new workflow. A finished channel can hold the
    // page id in both fields, so a provider that knows its page ids is asked.
    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );
    if (
      getIntegration?.pageRequiredToPost &&
      !!integration.rootInternalId &&
      integration.internalId === integration.rootInternalId &&
      !getIntegration.isPageId?.(integration.internalId)
    ) {
      throw new BadBody(
        integration.providerIdentifier,
        JSON.stringify({}),
        Buffer.from('{}'),
        'The connection of this channel was not finished. Please finish connecting it and select the page or account to post to, then try again.'
      );
    }

    integration = await this._integrationService.decryptTokens(integration);

    // kept only for in-flight postWorkflowV108 runs, which set a
    // heartbeatTimeout on this activity - removing the sender would kill
    // them. Under V109+ (no heartbeatTimeout) this is a no-op and can be
    // dropped once all V108 executions have drained
    return withHeartbeat(() =>
      this.handleDisconnect(integration, () =>
        this.postSocialBody(integration, posts, allowPending)
      )
    );
  }

  private async postSocialBody(
    integration: Integration,
    posts: Post[],
    allowPending: boolean
  ) {
    // Stage markers: whatever ran last is what a timed-out activity reports.
    // Providers that go through this.fetch overwrite these with the exact URL;
    // the ones on their own HTTP client (x, youtube, bluesky) are still
    // narrowed down to the step they hung on.
    setHeartbeatDetails('subscription lookup');
    if (process.env.STRIPE_SECRET_KEY) {
      const subscription = await this._subscriptionService.getSubscription(
        integration.organizationId
      );

      if (!subscription) {
        throw new Error('No active subscription found for this organization.');
      }
    }

    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    setHeartbeatDetails('update tags');
    const newPosts = await this._postService.updateTags(
      integration.organizationId,
      posts
    );

    setHeartbeatDetails('resolve media');
    const mappedPosts = await Promise.all(
      (newPosts || []).map(async (p) => ({
        id: p.id,
        message: stripHtmlValidation(
          getIntegration.editor,
          p.content,
          true,
          false,
          !/<\/?[a-z][\s\S]*>/i.test(p.content),
          getIntegration.mentionFormat,
          !!getIntegration.inlineImages?.(JSON.parse(p.settings || '{}'))
        ),
        settings: JSON.parse(p.settings || '{}'),
        media: await this._postService.updateMedia(
          p.id,
          JSON.parse(p.image || '[]'),
          getIntegration?.convertToJPEG || false
        ),
      }))
    );

    setHeartbeatDetails(`${integration.providerIdentifier}: publish`);
    const postNow =
      allowPending && getIntegration.postPending
        ? await getIntegration.postPending(
            integration.internalId,
            integration.token,
            mappedPosts,
            integration
          )
        : await getIntegration.post(
            integration.internalId,
            integration.token,
            mappedPosts,
            integration
          );

    // The post is already published at this point: the streak is best-effort,
    // failing the activity here would retry it and publish again.
    setHeartbeatDetails(`${integration.providerIdentifier}: published, streak`);
    try {
      await this._temporalService.client
        .getRawClient()
        .workflow.start('streakWorkflowV2', {
          args: [{ organizationId: integration.organizationId }],
          workflowId: `streak_${integration.organizationId}`,
          taskQueue: 'main',
          // Keep a running streak, it checks for newer posts before it ends
          workflowIdConflictPolicy: 'USE_EXISTING',
          typedSearchAttributes: new TypedSearchAttributes([
            {
              key: organizationId,
              value: integration.organizationId,
            },
          ]),
        });
    } catch (err) {
      /**empty**/
    }

    return postNow;
  }

  @ActivityMethod()
  async checkPostStatus(integration: Integration, pendingData: any) {
    integration = await this._integrationService.decryptTokens(integration);
    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    return this.handleDisconnect(integration, () =>
      getIntegration.checkPostStatus(integration.token, pendingData, integration)
    );
  }

  @ActivityMethod()
  async finalizePost(integration: Integration, pendingData: any) {
    integration = await this._integrationService.decryptTokens(integration);
    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    return withHeartbeat(() =>
      this.handleDisconnect(integration, () =>
        this.refreshAndRepeat(integration, (current) =>
          getIntegration.finalizePost(current.token, pendingData, current)
        )
      )
    );
  }

  @ActivityMethod()
  async inAppNotification(
    orgId: string,
    subject: string,
    message: string,
    sendEmail = false,
    digest = false,
    type: NotificationType = 'success'
  ) {
    await this._notificationService.inAppNotification(
      orgId,
      subject,
      message,
      sendEmail,
      digest,
      type
    );
  }

  @ActivityMethod()
  async globalPlugs(integration: Integration) {
    return this._postService.checkPlugs(
      integration.organizationId,
      integration.providerIdentifier,
      integration.id
    );
  }

  @ActivityMethod()
  async changeState(id: string, state: State, err?: any, body?: any) {
    await this._postService.changeState(id, state, err, body);

    const final =
      typeof err === 'string'
        ? err !== 'Already posted'
        : !!err?.cause?.timeoutType || FINAL_ERRORS.includes(err?.cause?.type);
    if (state === 'ERROR' && final && Array.isArray(body)) {
      // a failed notice must not repeat the change
      try {
        await this.informRepeatStopped(body[0]);
      } catch (e) {
        console.error(`Could not inform about the repeating post ${id}:`, e);
      }
    }
  }

  @ActivityMethod()
  async internalPlugs(integration: Integration, settings: any) {
    return this._postService.checkInternalPlug(
      integration,
      integration.organizationId,
      integration.id,
      settings
    );
  }

  @ActivityMethod()
  async sendWebhooks(postId: string, orgId: string, integrationId: string) {
    // Webhooks are best-effort and run after the post already published, so a
    // failure here must not fail the workflow.
    try {
      const webhooks = (await this._webhookService.getWebhooks(orgId)).filter(
        (f) => {
          return (
            f.integrations.length === 0 ||
            f.integrations.some((i) => i.integration.id === integrationId)
          );
        }
      );

      if (webhooks.length === 0) {
        return;
      }

      const post = await this._postService.getPostByForWebhookId(
        postId,
        integrationId
      );
      await Promise.all(
        webhooks.map(async (webhook) => {
          try {
            // webhook.url is validated at save time, but DNS can change
            // between then and now - pin resolution like every other
            // user-influenced outbound request.
            await fetch(webhook.url, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
              },
              body: JSON.stringify(post),
              // @ts-ignore — undici option, not in lib.dom fetch types
              dispatcher: getSsrfSafeDispatcher(),
            });
          } catch (e) {
            /**empty**/
          }
        })
      );
    } catch (err) {
      /**empty**/
    }
  }
  @ActivityMethod()
  async processPlug(data: {
    plugId: string;
    postId: string;
    delay: number;
    totalRuns: number;
    currentRun: number;
  }) {
    return this._integrationService.processPlugs(data);
  }

  @ActivityMethod()
  async processInternalPlug(data: {
    post: string;
    originalIntegration: string;
    integration: string;
    plugName: string;
    orgId: string;
    delay: number;
    information: any;
  }) {
    await this._integrationService.processInternalPlug(data);
  }

  @ActivityMethod()
  async refreshToken(
    integration: Integration
  ): Promise<false | AuthTokenDetails> {
    // The workflows call this from their catch block, an error thrown here
    // would fail the whole run: a token that cannot be read is answered like
    // a refresh that did not work, without flagging the channel
    try {
      integration = await this._integrationService.decryptTokens(integration);
    } catch (err) {
      console.error(
        `Could not read the tokens of integration ${integration?.id}:`,
        (err as Error)?.message
      );
      return false;
    }

    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    try {
      const refresh = await this._refreshIntegrationService.refresh(
        integration
      );
      if (!refresh) {
        return false;
      }

      if (getIntegration.refreshWait) {
        await timer(10000);
      }

      return refresh;
    } catch (err) {
      // the activity is retried, and after its last attempt the run fails with
      // the post still in QUEUE: the missing-posts sweep starts it again
      if (err instanceof RefreshLater) {
        throw err;
      }

      await this._refreshIntegrationService.setBetweenSteps(
        integration,
        (err as Error)?.message || ''
      );
      return false;
    }
  }

  @ActivityMethod()
  async refreshTokenWithCause(
    integration: Integration,
    cause: string
  ): Promise<false | AuthTokenDetails> {
    // The workflows call this from their catch block, an error thrown here
    // would fail the whole run: a token that cannot be read is answered like
    // a refresh that did not work, without flagging the channel
    try {
      integration = await this._integrationService.decryptTokens(integration);
    } catch (err) {
      console.error(
        `Could not read the tokens of integration ${integration?.id}:`,
        (err as Error)?.message
      );
      return false;
    }

    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    try {
      const refresh = await this._refreshIntegrationService.refresh(
        integration,
        cause
      );
      if (!refresh) {
        return false;
      }

      if (getIntegration.refreshWait) {
        await timer(10000);
      }

      return refresh;
    } catch (err) {
      // the activity is retried, and after its last attempt the run fails with
      // the post still in QUEUE: the missing-posts sweep starts it again
      if (err instanceof RefreshLater) {
        await this.refreshLater(integration, err);
        throw err;
      }

      await this._refreshIntegrationService.setBetweenSteps(
        integration,
        cause || (err as Error)?.message || ''
      );
      return false;
    }
  }

  // Only informs: the renewal is tried again whatever happens here
  private async refreshLater(integration: Integration, err: RefreshLater) {
    try {
      await this._postService.setWaitingReason(integration.id, err.message);

      // The sweep only starts recent posts in QUEUE: a later run of a repeating
      // post (published before, or edited long after its first date) is not
      // started again by anyone
      const { attempt, workflowExecution } = Context.current().info;
      const [, postId] =
        /^post_([^_]+)/.exec(workflowExecution?.workflowId || '') || [];
      if (attempt < REFRESH_ATTEMPTS || !postId) {
        return;
      }

      const post = await this._postService.getPostById(
        postId,
        integration.organizationId
      );
      const swept =
        post?.state === 'QUEUE' &&
        Date.now() - new Date(post.publishDate).getTime() <
          MISSING_POSTS_DAYS * 24 * HOUR_MS;
      if (post && !swept) {
        await this.informRepeatStopped(post);
      }
    } catch (e) {
      console.error(
        `Could not inform about the waiting posts of integration ${integration.id}:`,
        e
      );
    }
  }
}
