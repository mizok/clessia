/** 契約用：恢復停權，每張帳單都照收（先試算、再送畫面上看到的，#3455） */
export async function resumeDefault(
  post: (path: string, body: unknown) => Response | Promise<Response>,
  enrollmentId: string,
): Promise<Response> {
  const base = `/api/enrollments/${enrollmentId}/resume`;
  const preview = await post(`${base}/preview`, {});
  if (preview.status !== 200) return preview;
  const { data } = (await preview.json()) as {
    data: {
      invoices: Array<{ id: string; total: number; paid: number; dates: string[] }>;
      newInvoices: Array<{ amount: number }>;
    };
  };
  return post(base, {
    invoices: data.invoices.map(({ id, total, paid, dates }) => ({
      id,
      amount: null,
      total,
      paid,
      dates,
    })),
    newInvoicesTotal: data.newInvoices.reduce((n, i) => n + i.amount, 0),
    note: '契約',
  });
}
