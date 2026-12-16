import { randomBytes } from 'node:crypto';
import { createPrivate, initializeStaffCredentials, provisionStaffReviewer, recoverDeveloperCredential, checkRecoveredCredential } from '../dist/back-office/credential-maintenance.js';
import { OwnerRecoveryService } from '../dist/back-office/owner-recovery.js';
import { readPrivateFile } from '../dist/back-office/operator-source.js';
import { parsePlatformOperators } from '../dist/back-office/operators.js';
import { parseStaffDocument } from '../dist/back-office/staff-document.js';
import { readStaffTotpKey, stageStaffTotp } from '../dist/back-office/staff-totp.js';

const usage = `Protected server administrator command. Never pass credentials on the command line.
  staff:credentials -- init --file /private/staff-operators.json
    Initializes from CREDITS_PLATFORM_OPERATORS; refuses to overwrite a file.
  staff:credentials -- recover --file /private/staff-operators.json --operator company-owner --output /separate-private/new-credential.json --reason "INC-123 owner recovery"
    Rotates an existing developer credential; preserves ID, role and app scopes.
  staff:credentials -- stage-owner-email --file /private/staff-operators.json --operator company-owner
    Stages CREDITS_OWNER_RECOVERY_EMAIL using private CREDITS_OWNER_RECOVERY_SECRET.
    Requires authenticated mailbox verification and saved offline code before activation.
  staff:credentials -- check --file /private/staff-operators.json --receipt /separate-private/new-credential.json
    Checks whether a recovery receipt is current, without printing its secret.
  staff:credentials -- init-totp-key --output /protected-key-store/staff-totp.key
    Creates the dedicated encryption key. No authenticator is enrolled.
  staff:credentials -- add-reviewer --file /private/staff-operators.json --operator reviewed-account --display-name "Reviewer Name" --apps simulation --output /private-handover/credential.json --reason "Approved access reference"
    Creates a named admin with reviewed product scope and read-only pricing. Review the exact grant before running.
  staff:credentials -- stage-totp --file /private/staff-operators.json --key-file /protected-key-store/staff-totp.key --operator reviewed-account --output /private-handover/enrollment.png --reason "Scheduled staff enrollment"
    Stages an owner-only QR that expires after 15 minutes. The holder confirms it through the private console.
  staff:credentials -- reset-totp --file /private/staff-operators.json --key-file /protected-key-store/staff-totp.key --operator reviewed-account --output /private-handover/replacement.png --reason "Verified lost-phone incident"
    Revokes the previous authenticator and sessions, then stages a new private enrollment.
  staff:credentials -- totp-status --file /private/staff-operators.json
    Lists named staff and enrollment status without displaying secrets.
Directories must exist, belong to this OS user, and have mode0700. Files use0600.
Recovery relies on independently secured server/secret-manager access. No email
or MFA bypass is added. Audit events must be exported to monitored logs online.`;
try {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === '--help') { console.log(usage); }
  else {
    const options = new Map();
    const commands = {
      init: ['--file'], recover: ['--file', '--operator', '--output', '--reason'], check: ['--file', '--receipt'],
      'stage-owner-email': ['--file', '--operator'], 'init-totp-key': ['--output'], 'totp-status': ['--file'],
      'add-reviewer': ['--file', '--operator', '--display-name', '--apps', '--output', '--reason'],
      'stage-totp': ['--file', '--key-file', '--operator', '--output', '--reason'],
      'reset-totp': ['--file', '--key-file', '--operator', '--output', '--reason'],
    };
    const allowed = new Set(Object.hasOwn(commands, command) ? commands[command] : []);
    for (let i = 0; i < args.length; i += 2) {
      const key = args[i], value = args[i + 1];
      if (!allowed.has(key) || !value || value.startsWith('--') || options.has(key)) throw new Error('Invalid command options; use --help');
      options.set(key, value);
    }
    if (options.size !== allowed.size || !allowed.size) throw new Error('Missing or invalid command options; use --help');
    const file = options.get('--file');
    if (command === 'init') {
      await initializeStaffCredentials(file, parsePlatformOperators(process.env.CREDITS_PLATFORM_OPERATORS ?? '[]'));
      console.log('Private staff credential file initialized. Configure CREDITS_PLATFORM_OPERATORS_FILE with its absolute path.');
    } else if (command === 'stage-owner-email') {
      const service = new OwnerRecoveryService(file, process.env.CREDITS_OWNER_RECOVERY_SECRET ?? '');
      await service.stage(options.get('--operator'), process.env.CREDITS_OWNER_RECOVERY_EMAIL ?? '');
      console.log('Recovery address staged privately. Mailbox verification and an offline recovery code are required before activation. No email was sent.');
    } else if (command === 'recover') {
      const result = await recoverDeveloperCredential(file, options.get('--operator'), options.get('--output'), options.get('--reason'));
      console.log(JSON.stringify({ status: 'rotated', ...result, next: 'Import the private credential into your password manager. Monitor and review the recorded recovery event. No secret was printed.' }));
    } else if (command === 'init-totp-key') {
      await createPrivate(options.get('--output'), randomBytes(32).toString('base64url') + '\n');
      console.log('Private staff TOTP encryption key created. Store a protected backup separately from staff state.');
    } else if (command === 'add-reviewer') {
      const result = await provisionStaffReviewer(file, options.get('--operator'), options.get('--display-name'), options.get('--apps').split(','), options.get('--output'), options.get('--reason'));
      console.log(JSON.stringify({ status: 'reviewer_created', ...result }));
    } else if (command === 'stage-totp' || command === 'reset-totp') {
      const key = await readStaffTotpKey(options.get('--key-file'));
      const result = await stageStaffTotp(file, key, options.get('--operator'), options.get('--output'), options.get('--reason'), command === 'reset-totp');
      console.log(JSON.stringify({ status: 'enrollment_pending', ...result }));
    } else if (command === 'totp-status') {
      const document = parseStaffDocument(await readPrivateFile(file));
      console.log(JSON.stringify(document.operators.map(operator => {
        const factor = document.totpFactors?.find(item => item.operatorId === operator.id);
        const enrollment = !factor ? 'missing' : factor.enrollmentExpiresAt === null ? 'active' : factor.enrollmentExpiresAt > Date.now() ? 'pending' : 'expired';
        return { operatorId: operator.id, role: operator.role ?? 'developer', applications: operator.applications, pricingPermissions: operator.pricingPermissions ?? [], enrollment };
      })));
    } else {
      const current = await checkRecoveredCredential(file, options.get('--receipt'));
      console.log(current ? 'CURRENT: private receipt matches the active developer credential.' : 'NOT CURRENT: receipt does not match the active developer credential.');
      if (!current) process.exitCode = 1;
    }
  }
} catch {
  // Errors may carry filesystem/config content; never echo raw exceptions.
  console.error('Staff credential operation failed. Check private paths/permissions, account ID, audit log and any lock. If interrupted, use check to determine whether the saved receipt is current. No credential was printed.');
  process.exitCode = 1;
}
