import ResultsTracker from '@/frontend/ResultsTracker';
import AuthGate from '@/frontend/AuthGate';

export const metadata = { title: 'Results Tracker — EarningsLens' };

export default function ResultsPage() {
  return (
    <AuthGate feature="Results Tracker" description="Every tracked company's results this season: growth, margin change and the stock's move after filing.">
      <ResultsTracker />
    </AuthGate>
  );
}
