/** Use the running Node executable for yt-dlp's YouTube challenge solver. */
export const ytDlpRuntimeArgs = ['--js-runtimes', `node:${process.execPath}`] as const;
