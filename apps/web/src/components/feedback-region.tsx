import { Alert } from '@/components/ui/alert';
import type { ApiStatus } from '@/lib/api';

const FEEDBACK: Record<ApiStatus, { tone: 'good' | 'bad' | 'warn'; text: string }> = {
  PURCHASED: { tone: 'good', text: '🎉 Success! You secured the item.' },
  ALREADY_PURCHASED: { tone: 'good', text: '✅ You already secured this item.' },
  SOLD_OUT: { tone: 'bad', text: '😔 Sold out — all stock has been claimed.' },
  SALE_ENDED: { tone: 'bad', text: 'The sale has ended.' },
  SALE_NOT_STARTED: { tone: 'warn', text: 'The sale has not started yet.' },
  INVALID_REQUEST: { tone: 'bad', text: 'Please enter a valid user identifier.' },
  UNAUTHENTICATED: { tone: 'bad', text: 'Your session expired — please sign in again.' },
  RATE_LIMITED: { tone: 'warn', text: 'Too many attempts — please slow down and try again.' },
  BUSY: { tone: 'warn', text: 'Service is busy — please try again in a moment.' },
  SERVICE_UNAVAILABLE: { tone: 'bad', text: 'Service is busy — please try again.' },
};

interface FeedbackRegionProps {
  result: ApiStatus | null;
  authError: string | null;
  offline: boolean;
}

export function FeedbackRegion({ result, authError, offline }: FeedbackRegionProps) {
  const feedback = result ? FEEDBACK[result] : null;
  return (
    // Single polite live region, rendered unconditionally so it pre-exists any
    // announcement; the Alerts inside drop their implicit role="alert" so
    // feedback is announced once, not twice.
    <div id="auth-feedback" role="status" aria-live="polite" aria-atomic="true">
      {feedback && (
        <Alert variant={feedback.tone} role={undefined} className="mt-4 block">
          {feedback.text}
        </Alert>
      )}
      {authError && !feedback && (
        <Alert variant="bad" role={undefined} className="mt-4 block">
          {authError}
        </Alert>
      )}
      {offline && !feedback && !authError && (
        <Alert variant="bad" role={undefined} className="mt-4 block">
          Cannot reach the server.
        </Alert>
      )}
    </div>
  );
}
