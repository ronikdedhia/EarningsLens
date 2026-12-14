'use client';

import { useState, useEffect } from 'react';
import { apiFetch } from '@/frontend/api';

const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

export interface TrackedCompany { ticker: string; name: string; sector: string; tier: 'listed' | 'covered' | 'deep'; watch: boolean }

let _all: TrackedCompany[] | null = null;
let _loading: Promise<TrackedCompany[]> | null = null;

function loadAll(): Promise<TrackedCompany[]> {
  if (_all) return Promise.resolve(_all);
  _loading ??= apiFetch(`${API}/api/companies?scope=all`)
    .then(r => r.json())
    .then(d => {
      // watched first, then deep, covered, listed; A–Z within each
      const rank = (c: TrackedCompany) => (c.watch ? 0 : c.tier === 'deep' ? 1 : c.tier === 'covered' ? 2 : 3);
      _all = [...(d.companies ?? [])].sort((a: TrackedCompany, b: TrackedCompany) => rank(a) - rank(b) || a.ticker.localeCompare(b.ticker));
      return _all!;
    })
    .catch(() => { _loading = null; return []; });
  return _loading;
}

/** 2026-12-15: every tracked company (scope 'all') or only deep-coverage ones (transcript pages). */
export function useCompanies(scope: 'all' | 'deep' = 'all'): TrackedCompany[] {
  const pick = (cs: TrackedCompany[]) => (scope === 'deep' ? cs.filter(c => c.tier === 'deep') : cs);
  const [companies, setCompanies] = useState<TrackedCompany[]>(_all ? pick(_all) : []);
  useEffect(() => {
    let alive = true;
    loadAll().then(cs => { if (alive) setCompanies(pick(cs)); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope]);
  return companies;
}

export function useCompanyTickers(scope: 'all' | 'deep' = 'all'): string[] {
  return useCompanies(scope).map(c => c.ticker);
}
