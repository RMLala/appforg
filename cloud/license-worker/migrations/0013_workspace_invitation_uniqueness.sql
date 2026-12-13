-- A workspace may have at most one pending invitation per normalized email.
-- Expired invitations are marked expired by the invitation creation flow before a replacement is issued.
CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_invitation_pending_email
ON workspace_invitations(workspace_id, email_normalized)
WHERE status='pending';
