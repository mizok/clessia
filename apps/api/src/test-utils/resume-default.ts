/** 契約用：照恢復停權視窗的第一個選項恢復（先試算、再送畫面上的金額，#3455） */
export async function resumeDefault(
  post: (path: string, body: unknown) => Response | Promise<Response>,
  enrollmentId: string,
): Promise<Response> {
  const base = `/api/enrollments/${enrollmentId}/resume`;
  const preview = await post(`${base}/preview`, {});
  if (preview.status !== 200) return preview;
  const { data } = (await preview.json()) as {
    data: {
      invoices: Array<{ id: string; options: Array<{ value: string; waived: number }> }>;
      newInvoices: Array<{ amount: number }>;
    };
  };
  return post(base, {
    invoices: data.invoices.map(({ id, options }) => ({
      id,
      choice: options[0]!.value,
      waived: options[0]!.waived,
    })),
    newInvoicesTotal: data.newInvoices.reduce((n, i) => n + i.amount, 0),
    note: '契約',
  });
}
