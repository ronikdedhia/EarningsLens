import CompanyProfile from '@/frontend/CompanyProfile';
import AuthGate from '@/frontend/AuthGate';

export const metadata = { title: 'Company — EarningsLens' };

export default function CompanyPage() {
  return (
    <AuthGate
      feature="Company"
      description="Business overview and growth catalysts from the latest earnings call, forensic accounting checks on the filed numbers, fundamentals and scans."
    >
      <CompanyProfile />
    </AuthGate>
  );
}
