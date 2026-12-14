export type Preferences = {
  reviewActions: boolean;
  reviewAnswers: boolean;
  rawScreenshots: boolean;
};

// A run uses the user's settings at start. Tool arguments cannot change them.
export async function readPreferences(): Promise<Preferences> {
  const value = await chrome.storage.local.get(['reviewActions', 'reviewAnswers', 'rawScreenshots']);
  return {
    reviewActions: value.reviewActions === true,
    reviewAnswers: value.reviewAnswers === true,
    rawScreenshots: value.rawScreenshots !== false,
  };
}
