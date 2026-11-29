import React from 'react';
import { SearchIcon } from '@/components/icons/Icons';

type SearchFieldProps = {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  label: string; // accessible name, e.g. "Search networks"
};

/** The one search box used above every list. */
export default function SearchField({ value, onChange, placeholder, label }: SearchFieldProps) {
  return (
    <div className="relative w-full sm:max-w-xs">
      <SearchIcon className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-2" />
      <input
        type="search"
        aria-label={label}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="field pl-9"
      />
    </div>
  );
}
