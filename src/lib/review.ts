/**
 * Review rules shared by the blog and content-creator approval routes.
 *
 * Editors review and approve each other's work (src/lib/rbac.ts), so an
 * editor may not approve something they submitted themselves. Admins and
 * super admins can already publish directly, so the rule does not apply to
 * them.
 */
export function isBlockedSelfApproval(
  approver: { email?: string | null; role?: string | null } | null | undefined,
  submittedBy: string | null | undefined,
): boolean {
  if (!approver || approver.role !== 'editor') return false;
  const a = (approver.email ?? '').trim().toLowerCase();
  const s = (submittedBy ?? '').trim().toLowerCase();
  // An unknown submitter can't be shown to be someone else, so block.
  return !s || !a || a === s;
}

export const SELF_APPROVAL_MESSAGE =
  "You can't approve your own submission. Ask another editor or an admin to review it.";
