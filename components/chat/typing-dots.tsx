export default function TypingDots() {
  return (
    <span aria-hidden className="flex shrink-0 gap-[3px]">
      <span className="bg-subtle size-1 rounded-full motion-safe:animate-bounce" />
      <span className="bg-subtle size-1 rounded-full [animation-delay:150ms] motion-safe:animate-bounce" />
      <span className="bg-subtle size-1 rounded-full [animation-delay:300ms] motion-safe:animate-bounce" />
    </span>
  );
}
