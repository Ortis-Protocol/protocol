/**
 * `@ortis-protocol/nostr` — the Nostr primitives a Netizen node and its apps share.
 *
 * Wallet-derived identity, NIP-01 events, the wallet↔npub binding proof, and a
 * dependency-free relay client. Isomorphic: the same code runs in the Expo app,
 * in the allow-list syncer on the sovereign node, and in tests.
 *
 * See docs/superpowers/specs/2026-07-27-nostr-citizen-identity-bridge-design.md.
 */
export {
  NOSTR_KEY_DERIVATION_MESSAGE,
  deriveNostrIdentity,
  deriveNostrSecretKey,
  getPublicKeyHex,
  isNostrPubkey,
  npubDecode,
  npubEncode,
  nsecEncode,
} from "./keys";

export {
  KIND,
  buildDeletionEvent,
  buildEvent,
  buildNoteEvent,
  buildProfileEvent,
  buildVanishEvent,
  eventId,
  signEvent,
  verifyEvent,
} from "./events";
export type { NostrEvent, NostrTag, ProfileMetadata, UnsignedEvent } from "./events";

export {
  BINDING_ACCOUNT_TAG,
  BINDING_D_TAG,
  bindingStatement,
  buildBindingEvent,
  verifyBindingEvent,
} from "./binding";
export type { BindingFailure, BindingResult, BindingSubject } from "./binding";

export {
  AGENT_TAG,
  agentOf,
  buildAgentNoteEvent,
  buildAgentProfileEvent,
  deriveAgentIdentity,
  isAgentEvent,
} from "./agent";
export type { AgentIdentity } from "./agent";

export {
  KIND_DATE_BASED_EVENT,
  KIND_TIME_BASED_EVENT,
  buildCalendarEvent,
  parseCalendarEvent,
} from "./calendar";
export type { CalendarEventInput } from "./calendar";

export {
  AUTHORIZED_BY_TAG,
  authorizedBy,
  buildOrgProfileEvent,
  deriveOrgIdentity,
  withAuthorizedBy,
} from "./org";
export type { OrgIdentity } from "./org";

export {
  KIND_FORUM_CATEGORY,
  KIND_FORUM_REPLY,
  KIND_FORUM_THREAD,
  buildForumCategoryEvent,
  buildForumReplyEvent,
  buildForumThreadEvent,
  forumCategoryAddress,
} from "./forum";
export type { ForumCategoryInput, ForumEventRef, ForumThreadInput } from "./forum";

export { RelayClient } from "./relay";
export type { Filter, PublishResult, RelayOptions } from "./relay";

export { calcPaddedLen, getConversationKey, nip44Decrypt, nip44Encrypt } from "./nip44";

export {
  KIND_CONTACTS,
  KIND_FOLLOW_SET,
  KIND_MUTE_LIST,
  NETIZEN_ACCOUNT_TAG,
  UNFOLLOWED_SET_D,
  buildContactListEvent,
  buildPrivateListEvent,
  readPrivateItems,
} from "./social";

export {
  DELEGATED_MAX_SKEW_SECONDS,
  KIND_APP_KEY_GRANT,
  ON_BEHALF_TAG,
  appKeyGrantAddress,
  authorOf,
  buildAppKeyGrantEvent,
  buildAppKeyGrantRemovalEvent,
  buildDelegatedEvent,
  checkDelegatedEvent,
  delegationOf,
  grantEnd,
  isGrantActive,
  isGrantableKind,
  parseAppKeyGrant,
  unsignedAppKeyGrant,
} from "./appkeys";
export type {
  AppKeyGrant,
  AppKeyGrantInput,
  DelegatedFailure,
  DelegatedResult,
  Delegation,
  GrantFailure,
  GrantResult,
} from "./appkeys";

export { connectLink, randomHex, requestGrant } from "./connect";
export type { ConnectLinkInput, GrantWish, RelayPort, RequestOptions, RequestResult } from "./connect";

export {
  KIND_GIFT_WRAP,
  KIND_GROUP_INBOX,
  KIND_GROUP_KEY,
  KIND_SEAL,
  SEALED_TIME_SPREAD_SECONDS,
  buildGroupInboxEvent,
  createGroupKey,
  openSealed,
  parseGroupInbox,
  readGroupKey,
  sealFor,
  shareGroupKey,
} from "./sealed";
export type { GroupKey, GroupKeyShare, OpenFailure, OpenResult, Rumor, SealInput, SealOptions } from "./sealed";

export { RESTRICTED_KINDS, findLeaks, isRestrictedKind, visibilityOf } from "./privacy";
export type { Leak, LeakRule, Visibility } from "./privacy";
