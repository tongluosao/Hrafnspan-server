import { PageHeader } from '../components/ui';
import HealthPanel from './HealthPage';
import RelayPanel from './RelayPage';

export default function DiagnosticsPage() {
  return (
    <div className="max-w-3xl">
      <PageHeader title="连接诊断" />
      <div className="space-y-4">
        <HealthPanel />
        <RelayPanel />
      </div>
    </div>
  );
}
