import { runWorkerPage } from '@/platform/lib/async/worker-page';

import { lazyModule } from '@/modules/kernel/transport/workflow/lazy-module';

import { unwrapStepResult } from '../workflow/step-result-mapper';
import { toProviderCallId } from '../../domain/ids';

const loadModule = lazyModule(
  () => import('@/composition/accounting-pipeline')
);
const recovery = async () => (await loadModule()).getAccountingRecovery();

async function deliverStep(receiptId: string) {
  'use step';
  const id = unwrapStepResult(toProviderCallId(receiptId));
  return unwrapStepResult(await (await recovery()).deliver(id));
}
async function listStep(input: { before: string; after?: string }) {
  'use step';
  return unwrapStepResult(await (await recovery()).list(input));
}
async function summaryStep() {
  'use step';
  return unwrapStepResult(await (await recovery()).summary());
}
async function cutoffStep() {
  'use step';
  return (await recovery()).startedAt();
}
export async function accountingDeliveryWorkflow(input: { receiptId: string }) {
  'use workflow';
  return deliverStep(input.receiptId);
}
export async function accountingReconcileWorkflow() {
  'use workflow';
  const before = await cutoffStep();
  let after: string | undefined;
  let delivered = 0;
  let failed = 0;
  while (true) {
    // oxlint-disable-next-line no-await-in-loop -- durable cursor advances after a bounded batch.
    const page = await listStep({ before, after });
    if (!page.ids.length) break;
    // oxlint-disable-next-line no-await-in-loop -- deterministic bounded page processing.
    const counts = await runWorkerPage(
      page.ids,
      async (id) => (await deliverStep(id)).type === 'receipt_delivered'
    );
    delivered += counts.completed;
    failed += counts.failed;
    after = page.ids.at(-1);
  }
  const summary = await summaryStep();
  return { delivered, failed, pending: summary.pending };
}
