import RelativePerformance from '@/frontend/RelativePerformance';
import AuthGate from '@/frontend/AuthGate';

export const metadata = { title: 'Relative Performance — EarningsLens' };

export default function RelativePage() {
  return (
    <AuthGate feature="Relative Performance" description="Each stock and sector against the Nifty 500 over 1 week to 1 year.">
      <RelativePerformance />
    </AuthGate>
  );
}
