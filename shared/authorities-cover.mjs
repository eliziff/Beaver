import profiles from "./authorities-profiles.json" with { type: "json" };

const PROFILE_BY_ID = new Map(profiles.map((profile) => [profile.id, profile]));
const ROLES = new Map(profiles.map(({ id, coverRoles }) => [id, coverRoles ?? []]));

export const same = (left, right) => {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left)) return left.length === right.length && left.every((item, i) => same(item, right[i]));
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && same(left[key], right[key]));
};

/** The cover as a draft has it once it goes to the court `to` from the court `from`: where no party
 *  has been named and the roles are still the outgoing court's own, they become the new court's. */
export function courtCover(cover, from, to) {
  const unnamed = cover.partyGroups.every(({ parties }) => !parties.some((party) => party.trim()));
  const roles = cover.partyGroups.map(({ role }) => role.trim());
  const outgoing = ROLES.get(from) ?? [];
  if (!unnamed || roles.length && !same(roles, outgoing)) return cover;
  return { ...cover, partyGroups: (ROLES.get(to) ?? []).map((role) => ({ role, parties: [] })) };
}

/** The draft state once it switches to `profileId`: settings still at the outgoing court's default
 *  take the new court's; user-chosen values stay unless locked or unsupported by the new court. */
export function applyCourtProfile(state, profileId) {
  if (profileId === state.settings.profileId) return state;
  const profile = PROFILE_BY_ID.get(profileId);
  const previous = PROFILE_BY_ID.get(state.settings.profileId);
  if (!profile || !previous) throw new Error(`Unknown authorities profile: ${!profile ? profileId : state.settings.profileId}`);
  const defaults = previous.defaults.settings;
  const chosen = Object.entries(state.settings).filter(([key, value]) => key !== "profileId" &&
    !(Object.hasOwn(defaults, key) && same(defaults[key], value)) &&
    (key !== "filingMedium" && key !== "bookRole" || !!profile.options?.[key]?.some((option) => option.value === value)));
  const settings = { profileId, ...profile.defaults.settings, ...Object.fromEntries(chosen), ...profile.locked?.settings };
  if (profile.requirements?.markedPassages && settings.passageMarking === "none")
    settings.passageMarking = profile.defaults.settings.passageMarking;
  const outputMode = state.import.kind === "manual" ? "book" : profile.locked?.outputMode ??
    (state.outputMode === previous.defaults.outputMode ? profile.defaults.outputMode : state.outputMode);
  const insertIntoDocument = state.import.kind === "document" && state.import.fileType === "pdf" &&
    state.insertIntoDocument === !!previous.requirements?.documentOutputDefault
    ? !!profile.requirements?.documentOutputDefault : state.insertIntoDocument;
  return { ...state, settings, outputMode, insertIntoDocument, cover: courtCover(state.cover, previous.id, profile.id) };
}
