type OptionValue = string | boolean;

export function SegmentedControl<T extends OptionValue>({
  label, name, className = "seg", options, value, onChange,
}: {
  label: string; name: string; className?: string;
  options: ReadonlyArray<{ value: T; label: string }>;
  value: T; onChange: (value: T) => void;
}) {
  return (
    <div className={className} role="group" aria-label={label}>
      {options.map(option => (
        <label className="seg-opt" key={String(option.value)}>
          <input type="radio" name={name} checked={value === option.value} onChange={() => onChange(option.value)} />
          {option.label}
        </label>
      ))}
    </div>
  );
}
