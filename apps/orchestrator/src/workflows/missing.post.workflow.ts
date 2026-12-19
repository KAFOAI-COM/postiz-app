import {
  continueAsNew,
  patched,
  proxyActivities,
  sleep,
  workflowInfo,
} from '@temporalio/workflow';
import { PostActivity } from '@gitroom/orchestrator/activities/post.activity';

const { searchForMissingThreeHoursPosts } = proxyActivities<PostActivity>({
  startToCloseTimeout: '10 minute',
  retry: {
    maximumAttempts: 3,
    backoffCoefficient: 1,
    initialInterval: '2 minutes',
  },
});

// A search that failed for good (the worker stopped during its last attempt) must
// not end the hourly search: nothing starts it again before the backend restarts
async function search() {
  try {
    await searchForMissingThreeHoursPosts();
  } catch (err) {
    if (!patched('missing-post-keep-searching')) {
      throw err;
    }
  }
}

export async function missingPostWorkflow() {
  let loops = 0;
  await search();
  while (true) {
    await sleep('1 hour');

    // Keep the history small, the new run searches immediately so the hourly cadence is kept
    if (
      patched('missing-post-continue-as-new') &&
      (++loops >= 24 || workflowInfo().historyLength > 1000)
    ) {
      return await continueAsNew<typeof missingPostWorkflow>();
    }

    await search();
  }
}
