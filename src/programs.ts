/** The programs the desk runs: by default each is a name, found on PATH. */
export interface Programs {
  claude: string;
  tirion: string;
  gh: string;
  git: string;
  npm: string;
  node: string;
}

export const PROGRAMS: Programs = { claude: "claude", tirion: "tirion", gh: "gh", git: "git", npm: "npm", node: "node" };
