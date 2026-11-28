import type { AuthoritiesCover, AuthoritiesDraft, AuthoritiesProfileId } from "./authorities-contract";

export function courtCover<Cover extends AuthoritiesCover>(cover: Cover, from: string, to: string): Cover;
export function applyCourtProfile<State extends Pick<AuthoritiesDraft, "import" | "settings" | "outputMode" | "insertIntoDocument" | "cover">>(
  state: State,
  profileId: AuthoritiesProfileId,
): State;
