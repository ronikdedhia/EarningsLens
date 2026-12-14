import MarketPage from '@/frontend/MarketPage';
import AuthGate from '@/frontend/AuthGate';

export const metadata = { title: 'Market — EarningsLens' };

export default function Market() {
  return (
    <AuthGate feature="Market" description="The last session across tracked companies: indices, breadth, sectors, movers and 52-week highs and lows.">
      <MarketPage />
    </AuthGate>
  );
}
