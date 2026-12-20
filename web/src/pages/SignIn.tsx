// The page before signing in. On this PC: a web user's name and password (the owner opens it signed in with sandbox web
// open). On your network (HTTPS, LAN mode): the one-time code the PC shows under Remote access > Allow a new device, and a name for this device; the server then
// remembers the device for the days the owner chose.
import {
  ActionIcon,
  Alert,
  Button,
  Card,
  CopyButton,
  Group,
  PasswordInput,
  Stack,
  Text,
  TextInput,
  ThemeIcon,
  Title,
  Tooltip,
} from '@mantine/core';
import { IconBox, IconCheck, IconCopy, IconDeviceMobile, IconLock } from '@tabler/icons-react';
import { useState } from 'react';
import { api } from '../api';

/** A name for this device from its browser ("iPhone", "Android phone"), which the owner can tell apart. */
function guessName(): string {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? 'Android phone' : 'Android tablet';
  if (/Macintosh/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows PC';
  return 'Device';
}

/** A command to type, with a button that copies it. */
function Command({ text }: { readonly text: string }) {
  return (
    <span className="command-chip">
      {text}
      <CopyButton value={text}>
        {({ copied, copy }) => (
          <Tooltip label={copied ? 'Copied' : 'Copy'}>
            <ActionIcon size="sm" aria-label={'Copy ' + text} onClick={copy}>
              {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
            </ActionIcon>
          </Tooltip>
        )}
      </CopyButton>
    </span>
  );
}

function OnThisPc({ onSignedIn }: { readonly onSignedIn: () => void }) {
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (): Promise<void> => {
    setBusy(true);
    setProblem(null);
    try {
      await api.loginUser(name.trim(), password);
      onSignedIn();
    } catch (e) {
      setProblem(e instanceof Error ? e.message : 'Sign-in failed. Try again.');
      setPassword('');
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <Stack gap="sm">
        <Stack gap={6} align="center" ta="center">
          <ThemeIcon size={48} radius="md" variant="light">
            <IconLock size={24} stroke={1.6} />
          </ThemeIcon>
          <Title order={2}>Sign in to Sandbox</Title>
          <Text c="dimmed" size="sm">
            Use the name and password the owner of this PC gave you.
          </Text>
        </Stack>
        <TextInput
          label="Name"
          value={name}
          onChange={(e) => setName(e.currentTarget.value)}
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          maxLength={32}
          data-autofocus
        />
        <PasswordInput
          label="Password"
          value={password}
          onChange={(e) => setPassword(e.currentTarget.value)}
          autoComplete="current-password"
          maxLength={256}
        />
        {problem && (
          <Alert color="red" variant="light">
            {problem}
          </Alert>
        )}
        <Button type="submit" loading={busy} disabled={!name.trim() || !password}>
          Sign in
        </Button>
        <Text c="dimmed" size="xs" ta="center">
          The owner of this PC opens it signed in with:
        </Text>
        <Group justify="center">
          <Command text="sandbox web open" />
        </Group>
      </Stack>
    </form>
  );
}

function OnYourNetwork({ onSignedIn }: { readonly onSignedIn: () => void }) {
  const [code, setCode] = useState('');
  const [name, setName] = useState(guessName);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (): Promise<void> => {
    setBusy(true);
    setProblem(null);
    try {
      await api.pair(code, name);
      onSignedIn();
    } catch (e) {
      setProblem(e instanceof Error ? e.message : 'Sign-in failed. Check the code and try again.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <Stack gap="sm">
        <Stack gap={4} align="center" ta="center">
          <ThemeIcon size={48} radius="md" variant="light">
            <IconDeviceMobile size={24} stroke={1.6} />
          </ThemeIcon>
          <Title order={2} mt={6}>
            Sign in this device
          </Title>
          <Text c="dimmed" size="sm">
            On the PC, open Remote access and choose Allow a new device, then enter the code it shows.
          </Text>
        </Stack>
        <TextInput
          label="Pairing code"
          placeholder="ABCD-EFGH"
          value={code}
          onChange={(e) => setCode(e.currentTarget.value.toUpperCase())}
          autoCapitalize="characters"
          autoComplete="one-time-code"
          spellCheck={false}
          maxLength={12}
          styles={{ input: { fontFamily: 'var(--mantine-font-family-monospace)', letterSpacing: 2, fontSize: 20 } }}
          data-autofocus
        />
        <TextInput
          label="Name for this device"
          description="Shown in the PC’s list of devices."
          value={name}
          onChange={(e) => setName(e.currentTarget.value)}
          maxLength={40}
        />
        {problem && (
          <Alert color="red" variant="light">
            {problem}
          </Alert>
        )}
        <Button type="submit" loading={busy} disabled={code.replace(/[\s-]/g, '').length !== 8}>
          Sign in
        </Button>
        <Text c="dimmed" size="xs" ta="center">
          A certificate warning the first time is expected. If it appears again later, stop and ask the owner of the PC.
        </Text>
      </Stack>
    </form>
  );
}

export function SignIn({ onSignedIn, error }: { readonly onSignedIn: () => void; readonly error?: string }) {
  // #device shows the device form on this PC too (the preview's screenshots); signing in still needs the LAN listener.
  const lan = location.protocol === 'https:' || location.hash === '#device';
  return (
    <main className="signin-page">
      <Stack gap="lg" align="center" w="100%" maw={420}>
        <Group gap={10}>
          <div className="brand-mark" aria-hidden="true">
            <IconBox size={16} stroke={2} />
          </div>
          <Text fw={650}>Sandbox</Text>
        </Group>
        <Card w="100%" p="xl">
          {error && (
            <Stack mb="md" gap="xs">
              <Alert color="red" variant="light">
                {error}
              </Alert>
              <Button variant="default" onClick={onSignedIn}>
                Retry
              </Button>
            </Stack>
          )}
          {lan ? <OnYourNetwork onSignedIn={onSignedIn} /> : <OnThisPc onSignedIn={onSignedIn} />}
        </Card>
      </Stack>
    </main>
  );
}
