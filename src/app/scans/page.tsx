import Scans from '@/frontend/Scans';
import AuthGate from '@/frontend/AuthGate';

export const metadata = { title: 'Scans — EarningsLens' };

export default function ScansPage() {
  return (
    <AuthGate
      feature="Scans"
      description="Fundamental and holdings scans across the tracked companies, and forensic accounting flags."
    >
      <Scans />
    </AuthGate>
  );
}
