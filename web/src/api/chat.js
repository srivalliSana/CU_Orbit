import { api, getToken } from './auth';

// The server derives the acting user from the session, so the :userId segment
// is ignored — 'me' documents that rather than pretending it is meaningful.
export const getHome = (workspaceId = 'default') =>
  api(`/api/home/me/${workspaceId}`);

export const getMessages = (containerId, before) =>
  api(`/api/messages/${encodeURIComponent(containerId)}${before ? `?before=${before}` : ''}`);

export const sendMessage = ({ containerId, body, type = 'text', mediaUrl, mediaName, mediaMimeType, enrichedMentions, replyToId, forwardedFromName }) =>
  api('/api/messages', {
    method: 'POST',
    body: JSON.stringify({ channelId: containerId, body, type, mediaUrl, mediaName, mediaMimeType, enrichedMentions, replyToId, forwardedFromName }),
  });

export const starMessage = (messageId) => api(`/api/messages/${messageId}/star`, { method: 'POST' });
export const unstarMessage = (messageId) => api(`/api/messages/${messageId}/star`, { method: 'DELETE' });
export const getStarredMessages = (containerId) =>
  api(`/api/starred${containerId ? `?container_id=${encodeURIComponent(containerId)}` : ''}`);

export const getPinnedMessages = (containerId) =>
  api(`/api/containers/${encodeURIComponent(containerId)}/pinned`);

export const createPoll = (channelId, { question, options, multipleChoice, quizMode, correctOptionIndex, optionImages }) =>
  api(`/api/channels/${encodeURIComponent(channelId)}/polls`, {
    method: 'POST',
    body: JSON.stringify({ question, options, multipleChoice, quizMode, correctOptionIndex, optionImages }),
  });

export const votePoll = (pollId, optionIndex) =>
  api(`/api/polls/${pollId}/vote`, { method: 'POST', body: JSON.stringify({ optionIndex }) });

export const createEvent = (channelId, { title, description, eventAt }) =>
  api(`/api/channels/${encodeURIComponent(channelId)}/events`, {
    method: 'POST',
    body: JSON.stringify({ title, description, eventAt }),
  });

export const getEvent = (eventId) => api(`/api/events/${eventId}`);

export const rsvpEvent = (eventId, response) =>
  api(`/api/events/${eventId}/rsvp`, { method: 'POST', body: JSON.stringify({ response }) });

export const getSharedMedia = (containerId, type) =>
  api(`/api/containers/${encodeURIComponent(containerId)}/media?type=${encodeURIComponent(type)}`);

export const reactToMessage = (messageId, emoji) =>
  api(`/api/messages/${messageId}/reactions`, { method: 'POST', body: JSON.stringify({ emoji }) });

export const deleteMessage = (messageId) =>
  api(`/api/messages/${messageId}`, { method: 'DELETE' });

export const hideMessage = (messageId) =>
  api(`/api/messages/${messageId}/hide`, { method: 'POST' });

export const editMessage = (messageId, body) =>
  api(`/api/messages/${messageId}`, { method: 'PUT', body: JSON.stringify({ body }) });

export const setMessagePinned = (messageId, pinned) =>
  api(`/api/messages/${messageId}`, { method: 'PUT', body: JSON.stringify({ pinned }) });

export const setTyping = (channelId) =>
  api(`/api/channels/${encodeURIComponent(channelId)}/typing`, { method: 'POST', body: '{}' })
    .catch(() => {});   // typing is best-effort; never surface a failure

export const getTyping = (channelId) =>
  api(`/api/channels/${encodeURIComponent(channelId)}/typing`).catch(() => []);

export async function uploadFile(file) {
  const form = new FormData();
  form.append('file', file);
  // Deliberately not using api(): FormData must set its own multipart boundary.
  const token = getToken();
  const res = await fetch('/api/upload', {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: form,
  });
  if (!res.ok) throw new Error('Upload failed');
  return res.json();
}

// signed_in=true excludes accounts that were only ever bulk-provisioned
// (bulk-add, promote-by-email) and have never actually opened the app —
// not someone real to add to a channel or group yet.
export const listUsers = () => api('/api/users?signed_in=true');

export const createGroup = ({ workspaceId, name, description, type, members }) =>
  api(`/api/workspaces/${encodeURIComponent(workspaceId || 'default')}/channels`, {
    method: 'POST',
    body: JSON.stringify({ name, description, type, members }),
  });

// --- People (CampusOne directory is authoritative) ---

export const searchDirectory = (q) =>
  api(`/api/directory/search?q=${encodeURIComponent(q || '')}`);

// --- Message-content search ---

export const searchMessages = (q) =>
  api(`/api/search?q=${encodeURIComponent(q || '')}`).then((d) => d.messages || []);

export const getPerson = ({ id, email }) =>
  api(`/api/directory/person?${id ? `id=${encodeURIComponent(id)}` : `email=${encodeURIComponent(email)}`}`);

/** Opens a DM, creating their account from the directory if this is the first. */
export const startDm = (email) =>
  api('/api/directory/dm', { method: 'POST', body: JSON.stringify({ email }) });

// --- Read state ---

export const markConversationRead = (containerId) =>
  api(`/api/conversations/${encodeURIComponent(containerId)}/read`, { method: 'POST', body: '{}' })
    .catch(() => {});   // best-effort; never block the UI

export const getReads = (messageId) => api(`/api/messages/${messageId}/reads`);

// --- Per-conversation prefs (pin/mute/hide) + global DND ---

export const setConversationPref = (containerId, action, value, durationMinutes) =>
  api(`/api/conversations/${encodeURIComponent(containerId)}/prefs`, {
    method: 'POST',
    body: JSON.stringify({ action, value, duration_minutes: durationMinutes }),
  });

export const getConversationPrefs = (containerId) =>
  api(`/api/conversations/${encodeURIComponent(containerId)}/prefs`);

export const setDoNotDisturb = (minutes) =>
  api('/api/users/me/dnd', { method: 'POST', body: JSON.stringify({ minutes }) });

// --- Interactive message buttons (Apps platform) ---

export const sendMessageAction = (messageId, actionId, value) =>
  api(`/api/messages/${messageId}/actions`, { method: 'POST', body: JSON.stringify({ action_id: actionId, value }) });
