type OptionValue = string | boolean;

interface SegmentedControlProps<T extends OptionValue> {
  label: string;
  name: string;
  className?: string;
  options: ReadonlyArray<{ value: T; label: string; count?: number }>;
  value: T;
  onChange: (value: T) => void;
}

export function SegmentedControl<T extends OptionValue>({
  label, name, className = "seg", options, value, onChange,
}: SegmentedControlProps<T>) {
  return (
    <div className={className} role="group" aria-label={label}>
      {options.map(option => (
        <label className="seg-opt" key={String(option.value)}>
          <input type="radio" name={name} checked={value === option.value} onChange={() => onChange(option.value)} />
          {option.label}
          {option.count !== undefined && <span className="fig terms-seg-count">{option.count}</span>}
        </label>
      ))}
    </div>
  );
}
