interface FilterLineProps {
  title: string;
  values: readonly string[];
  active: string;
  onChange: (value: string) => void;
}

export function FilterLine({ title, values, active, onChange }: FilterLineProps) {
  return (
    <div className="filter-line" role="group" aria-label={title}>
      <b>{title}</b>
      {values.map((value) => (
        <button
          key={value}
          type="button"
          aria-pressed={value === active}
          onClick={() => onChange(value)}
          className={`filter-pill ${value === active ? "active" : ""}`}
        >
          {value}
        </button>
      ))}
    </div>
  );
}
