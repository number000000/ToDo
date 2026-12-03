
import { useState } from 'react';
import type { CSSProperties } from 'react';
import {
  getNextRepeatDate,
  type RepeatCustom,
} from '../lib/recurrence';
import type { RepeatRule } from '../types/todo';

interface CustomRepeatEditorProps {
  initialValue?: RepeatCustom | null;
  firstDueDate: string;
  onSave: (value: RepeatCustom) => void;
  onCancel: () => void;
}

export function formatRepeatLabel(
  rule: RepeatRule | undefined,
  custom?: RepeatCustom | null
): string {
  if (!rule || rule === 'none') return 'Repeat';

  if (rule === 'custom' && custom) {
    const unit =
      custom.interval === 1
        ? custom.unit.slice(0, -1)
        : custom.unit;

    return `Every ${custom.interval} ${unit}`;
  }

  return rule.charAt(0).toUpperCase() + rule.slice(1);
}

function formatDueDate(ymd: string): string {
  return new Date(`${ymd}T00:00:00`).toLocaleDateString(
    undefined,
    {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    }
  );
}

export function CustomRepeatEditor({
  initialValue,
  firstDueDate,
  onSave,
  onCancel,
}: CustomRepeatEditorProps) {
  const [interval, setInterval] = useState(
    String(initialValue?.interval ?? 1)
  );

  const [unit, setUnit] = useState<RepeatCustom['unit']>(
    initialValue?.unit ?? 'weeks'
  );

  const numericInterval = Number(interval);

  const isValid =
    Number.isInteger(numericInterval) &&
    numericInterval >= 1 &&
    numericInterval <= 999;

  const custom: RepeatCustom = {
    interval: numericInterval,
    unit,
    days: [],
  };

  const nextDueDate = isValid
    ? getNextRepeatDate({
        baseDate: firstDueDate,
        rule: 'custom',
        custom,
      })
    : null;

  const inputStyle: CSSProperties = {
    minHeight: '38px',
    padding: '6px 10px',
    border: '1px solid var(--color-border)',
    borderRadius: '6px',
    background: 'var(--color-surface)',
    color: 'var(--color-text)',
    font: 'inherit',
  };

  return (
    <div style={{ padding: '12px', minWidth: 0 }}>
      <div
        style={{
          fontWeight: 600,
          marginBottom: '12px',
        }}
      >
        Repeat every ...
      </div>

      <div
        style={{
          display: 'flex',
          gap: '8px',
          alignItems: 'center',
        }}
      >
        <input
          type="number"
          min={1}
          max={999}
          step={1}
          value={interval}
          aria-label="Repeat interval"
          onChange={(e) => setInterval(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
            }
          }}
          style={{
            ...inputStyle,
            width: '65px',
          }}
        />

        <select
          aria-label="Repeat unit"
          value={unit}
          onChange={(e) =>
            setUnit(e.target.value as RepeatCustom['unit'])
          }
          style={{
            ...inputStyle,
            flex: 1,
            minWidth: 0,
          }}
        >
          <option value="days">days</option>
          <option value="weeks">weeks</option>
          <option value="months">months</option>
          <option value="years">years</option>
        </select>
      </div>

      <div
        style={{
          fontSize: '0.78rem',
          color: 'var(--color-text-2)',
          lineHeight: 1.6,
          margin: '12px 0',
        }}
      >
        <div>
          First due date: {formatDueDate(firstDueDate)}
        </div>

        {nextDueDate && (
          <div>
            Next due date: {formatDueDate(nextDueDate)}
          </div>
        )}

        {!isValid && (
          <div style={{ color: '#ef4444' }}>
            Enter a whole number between 1 and 999.
          </div>
        )}
      </div>

      <div
        style={{
          display: 'flex',
          gap: '8px',
        }}
      >
        <button
          type="button"
          className="chip-btn"
          style={{ flex: 1 }}
          onClick={onCancel}
        >
          Cancel
        </button>

        <button
          type="button"
          className="chip-btn"
          disabled={!isValid}
          style={{
            flex: 1,
            background: 'var(--color-accent)',
            color: 'var(--color-text-inverse)',
            opacity: isValid ? 1 : 0.5,
          }}
          onClick={() => {
            if (isValid) onSave(custom);
          }}
        >
          Save
        </button>
      </div>
    </div>
  );
}

interface QuickAddRepeatMenuProps {
  rule: RepeatRule;
  custom: RepeatCustom | null;
  firstDueDate: string;
  onSelect: (
    rule: RepeatRule,
    custom: RepeatCustom | null
  ) => void;
}

export function QuickAddRepeatMenu({
  rule,
  custom,
  firstDueDate,
  onSelect,
}: QuickAddRepeatMenuProps) {
  const [editingCustom, setEditingCustom] = useState(false);

  if (editingCustom) {
    return (
      <CustomRepeatEditor
        initialValue={custom}
        firstDueDate={firstDueDate}
        onCancel={() => setEditingCustom(false)}
        onSave={(value) => onSelect('custom', value)}
      />
    );
  }

  return (
    <div role="menu" aria-label="Repeat options">
      {(
        [
          'daily',
          'weekdays',
          'weekly',
          'monthly',
          'yearly',
        ] as const
      ).map((r) => (
        <button
          key={r}
          type="button"
          role="menuitem"
          className={`account-popover-item ${
            rule === r ? 'active' : ''
          }`}
          onClick={() => onSelect(r, null)}
        >
          {formatRepeatLabel(r)}
        </button>
      ))}

      <button
        type="button"
        role="menuitem"
        className={`account-popover-item ${
          rule === 'custom' ? 'active' : ''
        }`}
        onClick={() => setEditingCustom(true)}
      >
        Custom…
      </button>

      {rule !== 'none' && (
        <button
          type="button"
          role="menuitem"
          className="account-popover-item danger"
          onClick={() => onSelect('none', null)}
        >
          Never
        </button>
      )}
    </div>
  );
}
