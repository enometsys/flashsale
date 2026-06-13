import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

interface IdentifyFormProps {
  identifier: string;
  busy: boolean;
  onIdentifierChange: (v: string) => void;
  onSubmit: () => void;
}

export function IdentifyForm({
  identifier,
  busy,
  onIdentifierChange,
  onSubmit,
}: IdentifyFormProps) {
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      <Label htmlFor="identifier" className="text-muted-foreground">
        Your identifier (username or email)
      </Label>
      <Input
        id="identifier"
        type="text"
        value={identifier}
        placeholder="alice@example.com"
        autoComplete="username"
        aria-describedby="auth-feedback" // id rendered by feedback-region
        className="h-12 rounded-xl text-base"
        onChange={(e) => onIdentifierChange(e.target.value)}
      />
      <Button type="submit" disabled={busy} className="mt-1.5 h-12 rounded-xl text-base font-bold">
        {busy ? 'Signing in…' : 'Continue'}
      </Button>
    </form>
  );
}
