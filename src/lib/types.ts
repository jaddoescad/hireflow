export type Company = { id: string; name: string; created_by: string };
export type Member = {
  company_id: string;
  user_id: string;
  email: string;
  role: "admin" | "member";
  enabled: boolean;
};
export type Stage = {
  id: string;
  company_id: string;
  name: string;
  position: number;
  color: string;
};
export type Candidate = {
  id: string;
  company_id: string;
  stage_id: string;
  name: string;
  email: string | null;
  phone: string | null;
  job_title: string;
  experience: string;
  tags: string[];
  source: string;
  source_id?: string | null;
  attributes: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  score_average?: number | null;
  score_count?: number;
};
export type Activity = {
  id: string;
  company_id: string;
  candidate_id: string | null;
  kind: "sms" | "call" | "note" | "stage" | "email";
  direction: "incoming" | "outgoing" | null;
  body: string;
  phone: string | null;
  email: string | null;
  occurred_at: string;
  read_at: string | null;
  metadata: {
    subject?: string;
    attachments?: {
      path?: string;
      name: string;
      size: number;
      unavailable?: string;
    }[];
    [key: string]: unknown;
  };
};
// Calls, texts and emails with a candidate in both directions; `answered` calls and the `_in` replies are
// included in the totals.
export type Outreach = {
  calls: number;
  answered: number;
  texts: number;
  texts_in: number;
  emails: number;
  emails_in: number;
};
// A candidate's latest interview recording that has video, shown on their board card.
export type CandidateVideo = {
  name: string;
  fireflies_id?: string | null;
  starts_at: string | null;
  ends_at: string | null;
  interview: { title: string; candidate_id: string };
};
export type Invitation = {
  id: string;
  email: string;
  role: string;
  expires_at: string;
  accepted_at: string | null;
  revoked_at: string | null;
  created_at: string;
};
export type ScoreCategory = {
  id: string;
  company_id: string;
  name: string;
  description: string;
  position: number;
  archived_at: string | null;
};
export type CandidateScore = {
  company_id: string;
  candidate_id: string;
  category_id: string;
  rating: number | null;
  note: string;
  updated_by: string | null;
  updated_at: string;
  version: number;
};
export type ScorecardData = {
  categories: ScoreCategory[];
  scores: CandidateScore[];
};
export type Workspace = {
  companies: Company[];
  company: Company | null;
  membership: Member | null;
  members: Member[];
  stages: Stage[];
  score_categories: ScoreCategory[];
  candidates: Candidate[];
  activities: Activity[];
  outreach: Record<string, Outreach>;
  videos: CandidateVideo[];
  invitations: Invitation[];
  integration: {
    fireflies_connected?: boolean;
    fireflies_account?: string | null;
    google_available: boolean;
    google_connected: boolean;
    google_account: string | null;
    gmail_synced_at: string | null;
    gmail_error: string | null;
    intake_configured: boolean;
    quo_configured: boolean;
    quo_phone: string | null;
    quo_phone_id: string | null;
    last_intake_at: string | null;
    last_quo_at: string | null;
  } | null;
  user: { id: string; email: string };
};
