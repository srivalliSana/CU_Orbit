export interface User {
  id: string;
  name: string;
  email?: string;
  campusEmail?: string;
  campus_email?: string;
  role: string;
  is_superadmin?: boolean;
  avatarUrl?: string | null;
  handle?: string;
  bio?: string;
  status_emoji?: string;
  status_text?: string;
  status_expires_at?: string | null;
  email_digest_opt_out?: boolean;
  has_onboarded?: boolean;
  twofa_enabled?: boolean;
  is_blocked_by_me?: boolean;
  is_active?: boolean;
  dnd_until?: string | null;
  birthday?: string | null;
}

export interface MessagePreview {
  sender_id: string;
  sender_name: string;
  text: string;
  sent_at: number;
  type: string;
  sender_is_self: boolean;
}

export interface ChannelSummary {
  id: string;
  name: string;
  workspace_id: string;
  is_member: boolean;
  is_muted: boolean;
  is_pinned: boolean;
  last_message_preview: MessagePreview | null;
  unread_count: number;
  has_unread_mention: boolean;
  avatar_url?: string | null;
  section?: string | null;
}

export interface DmSummary {
  id: string;
  other_user_id: string;
  other_user_name: string;
  other_user_avatar_url: string | null;
  presence: string;
  is_pinned: boolean;
  is_muted: boolean;
  unread_count: number;
  has_unread_mention: boolean;
  last_message_preview: MessagePreview | null;
}

export interface HomeFeed {
  channels: ChannelSummary[];
  dms: DmSummary[];
}

export interface EnrichedMention {
  user_id: string;
  display_name: string;
  phone: string;
}

export interface Reaction {
  userId: string;
  userName: string;
  emoji: string;
}

export interface Message {
  id: string;
  channel_id: string | null;
  dm_id: string | null;
  sender_id: string;
  sender_name: string;
  sender_avatar_url: string | null;
  text: string;
  sent_at: number;
  type: string;
  attachments: Array<{
    type: string;
    url?: string;
    name?: string;
    mimeType?: string;
    // Present only on an "actions" block (a bot's interactive buttons) —
    // mutually exclusive with url/name/mimeType above.
    buttons?: Array<{ action_id: string; text: string; value?: string; style?: "primary" | "danger" }>;
  }>;
  reactions: Reaction[];
  status: string;
  // Client-only: set while a just-sent message is still an optimistic local
  // echo (not yet confirmed by the server) or failed to send at all. Never
  // present on anything that came from the API.
  pending?: boolean;
  failed?: boolean;
  is_pinned?: boolean;
  is_starred?: boolean;
  edited_at?: string | null;
  reply_to?: { id: string; sender_name: string; text: string } | null;
  forwarded_from?: { sender_name: string } | null;
  poll?: {
    id: string;
    channel_id: string;
    question: string;
    options: string[];
    multiple_choice: boolean;
    closed: boolean;
    total_votes: number;
    counts: number[];
    voters: { id: string; name: string; avatarUrl: string | null }[][];
    my_votes: number[];
    voted_members: number;
    total_members: number;
    // Channel Quiz fields — all null/false for an ordinary poll.
    quiz_mode: boolean;
    option_images: (string | null)[] | null;
    correct_option_index: number | null;
    my_correct: boolean | null;
    correct_count: number | null;
  } | null;
  event?: {
    id: string;
    channel_id: string;
    created_by: string;
    created_by_name: string | null;
    title: string;
    description: string | null;
    event_at: number;
    counts: { yes: number; no: number; maybe: number };
    my_response: "yes" | "no" | "maybe" | null;
    is_past: boolean;
  } | null;
  enriched_mentions: EnrichedMention[];
}
