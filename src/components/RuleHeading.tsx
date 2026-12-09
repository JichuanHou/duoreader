export function RuleHeading({ children }: { children: string }) {
  return (
    <div className="rule-heading">
      <h6>{children}</h6>
      <span className="rule" />
    </div>
  );
}
