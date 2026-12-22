export const todayBlockIds = ["compose", "attention", "active", "results", "shortcuts"] as const;
export type TodayBlockId = typeof todayBlockIds[number];

export type TodayBlockPreference = {
  id: TodayBlockId;
  pinned: boolean;
  hidden: boolean;
};

export function readTodayLayout(raw: string | null): TodayBlockPreference[] {
  let stored: unknown;
  try {
    stored = raw ? JSON.parse(raw) : [];
  } catch {
    stored = [];
  }

  const preferences: TodayBlockPreference[] = [];
  if (Array.isArray(stored)) {
    for (const item of stored) {
      if (!item || typeof item !== "object") continue;
      const id = todayBlockIds.find(candidate => candidate === item.id);
      if (!id || preferences.some(block => block.id === id)) continue;
      preferences.push({ id, pinned: item.pinned === true, hidden: item.hidden === true });
    }
  }
  for (const id of todayBlockIds) {
    if (!preferences.some(block => block.id === id)) preferences.push({ id, pinned: false, hidden: false });
  }
  return preferences;
}

export function visibleTodayBlocks(preferences: TodayBlockPreference[]) {
  return [
    ...preferences.filter(block => !block.hidden && block.pinned),
    ...preferences.filter(block => !block.hidden && !block.pinned),
  ];
}

export function moveTodayBlock(preferences: TodayBlockPreference[], id: TodayBlockId, direction: -1 | 1) {
  const block = preferences.find(preference => preference.id === id);
  if (!block || block.hidden) return preferences;

  const peers = preferences.filter(preference => !preference.hidden && preference.pinned === block.pinned);
  const neighbor = peers[peers.indexOf(block) + direction];
  if (!neighbor) return preferences;

  return preferences.map(preference => {
    if (preference === block) return neighbor;
    if (preference === neighbor) return block;
    return preference;
  });
}
