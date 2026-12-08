export function clickupFolderUrl(teamId: string, folderId: string) {
  return `https://app.clickup.com/${encodeURIComponent(teamId)}/v/o/f/${encodeURIComponent(folderId)}`;
}
