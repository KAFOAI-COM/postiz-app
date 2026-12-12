import { ToolRefusedError } from '@gitroom/nestjs-libraries/integrations/social.abstract';

const reasons = {
  spam_risk_too_many_posts:
    'TikTok does not allow more posts from this account today',
  spam_risk_user_banned_from_posting:
    'TikTok does not allow this account to post',
  reached_active_user_cap:
    'TikTok does not allow additional posting users for this app today',
} as const;

export type TikTokPostingRestriction = keyof typeof reasons;

// Only fixed reason codes/messages may cross the public API boundary.
export class TikTokCreatorInfoError extends ToolRefusedError {
  constructor(public readonly code: TikTokPostingRestriction) {
    super(reasons[code], code);
  }
}

export function isTikTokPostingRestriction(
  value: unknown,
): value is TikTokPostingRestriction {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(reasons, value)
  );
}
