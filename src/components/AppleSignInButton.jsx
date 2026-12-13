import { Button } from "@/components/ui/button";

export default function AppleSignInButton({ onClick }) {
  return (
    <Button
      type="button"
      variant="outline"
      className="mb-3 h-12 w-full border-foreground/30 bg-primary-foreground text-sm font-medium text-foreground hover:bg-primary-foreground hover:text-foreground [&_svg]:size-5"
      onClick={onClick}
    >
      <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false" className="mr-2 h-5 w-5">
        <path d="M17.05 20.28c-.98.95-2.05.8-3.08.35-1.09-.46-2.09-.48-3.24 0-1.44.62-2.2.44-3.06-.35C2.79 15.25 3.51 7.59 9.05 7.31c1.35.07 2.29.74 3.08.8 1.18-.24 2.31-.93 3.57-.84 1.51.12 2.64.72 3.39 1.8-3.1 1.86-2.36 5.94.48 7.08-.57 1.49-1.31 2.97-2.53 4.14l.01-.01ZM12.03 7.25c-.15-2.21 1.65-4.03 3.72-4.21.29 2.55-2.32 4.45-3.72 4.21Z" />
      </svg>
      Continue with Apple
    </Button>
  );
}