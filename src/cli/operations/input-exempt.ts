// Input fields of a command that the command line deliberately does not take, each with why (cli.test.ts checks
// that every other field is a positional or a flag).

/** definition id -> field -> why the command line does not take it. */
export const CLI_INPUT_EXEMPT: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'accounts.service.import': { file: 'the menu and the web ask for a file; the command line takes --from' },
  'sessions.restart': {
    session: 'the menu passes its highlighted session; the command line uses --all or this folder',
  },
  'storage.show': { measure: 'the command line always measures (the default)' },
  'vpn.status': { tunnel: 'the command line always asks the running sandbox (the default)' },
};
