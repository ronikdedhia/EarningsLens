import ManageCompanies from '@/frontend/ManageCompanies';
import AlertsPanel from '@/frontend/AlertsPanel';
import BillingPanel from '@/frontend/BillingPanel';
import AuthGate from '@/frontend/AuthGate';

export const metadata = { title: 'Coverage — EarningsLens' };

export default function PipelinePage() {
  return (
    <AuthGate
      feature="Coverage"
      description="Add companies to your coverage universe. EarningsLens auto-discovers and ingests BSE earnings call PDFs. Free accounts can track up to 2 companies, with optional email alerts about them."
    >
      <div className="space-y-6">
        <ManageCompanies />
        <BillingPanel />
        <AlertsPanel />
      </div>
    </AuthGate>
  );
}
