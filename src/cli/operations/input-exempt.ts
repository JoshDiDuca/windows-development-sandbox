// Input fields of a command that the command line deliberately does not take, each with why (cli.test.ts checks
// that every other field is a positional or a flag).

/** definition id -> field -> why the command line does not take it. */
export const CLI_INPUT_EXEMPT: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'git.state': { project: 'the command line works on the folder you are in (--workspace names another)' },
  'git.status': { project: 'the command line works on the folder you are in (--workspace names another)' },
  'git.log': { project: 'the command line works on the folder you are in (--workspace names another)' },
  'git.commit': { project: 'the command line works on the folder you are in (--workspace names another)' },
  'git.diff': { project: 'the command line works on the folder you are in (--workspace names another)' },
  'git.file': { project: 'the command line works on the folder you are in (--workspace names another)' },
  'git.blame': { project: 'the command line works on the folder you are in (--workspace names another)' },
  'git.tree': { project: 'the command line works on the folder you are in (--workspace names another)' },
  'git.message': { project: 'the command line works on the folder you are in (--workspace names another)' },
  'git.identities': { project: 'the command line works on the folder you are in (--workspace names another)' },
  'git.stage': { project: 'the command line works on the folder you are in (--workspace names another)' },
  'git.unstage': { project: 'the command line works on the folder you are in (--workspace names another)' },
  'git.stageHunk': { project: 'the command line works on the folder you are in (--workspace names another)' },
  'git.commitChanges': { project: 'the command line works on the folder you are in (--workspace names another)' },
  'git.push': { project: 'the command line works on the folder you are in (--workspace names another)' },
  'git.identity.use': { project: 'the command line works on the folder you are in (--workspace names another)' },
  'accounts.service.import': { file: 'the menu and the web ask for a file; the command line takes --from' },
  'claude.settings.edit': {
    json: 'the menu and the web ask for the JSON; the command line takes --from',
    expectHash: 'the web and the menu send the hash of the file they showed; the command line has no earlier view',
  },
  'claude.settings.set': { expectHash: 'the web and the menu send the hash of the file they showed' },
  'claude.settings.unset': { expectHash: 'the web and the menu send the hash of the file they showed' },
  'sessions.restart': {
    session: 'the menu passes its highlighted session; the command line uses --all or this folder',
  },
  'storage.show': { measure: 'the command line always measures (the default)' },
  'vpn.status': { tunnel: 'the command line always asks the running sandbox (the default)' },
};
