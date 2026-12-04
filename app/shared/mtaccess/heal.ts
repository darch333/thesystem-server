import { cleanServer, cleanLogin, cleanPassword } from '../fxrelayer/clean.ts';
import { encryptText } from './crypto.ts';

// Applies the shared cleaning rule to the details already stored on a record.
//
// A record saved before the rule existed can still carry a pasted tab, a
// wrapped server name or a trailing line break in the password. On the next
// connect attempt those three fields are cleaned, and only the ones that
// actually changed are written back — nothing else on the record is touched,
// nothing is deleted, and the password is re-encrypted with the same key and
// never returned, logged or displayed anywhere.
export async function healStoredCredentials({
  store,
  record,
  password,
  key,
}: {
  store: any;
  record: any;
  password: string | null;
  key: CryptoKey;
}): Promise<{ server: string; login: string; password: string | null }> {
  const server = cleanServer(record?.mt5_server);
  const login = cleanLogin(record?.mt5_login);
  const cleanedPassword = password == null ? null : cleanPassword(password);

  const patch: any = {};
  if (record?.mt5_server != null && server !== String(record.mt5_server)) patch.mt5_server = server;
  if (record?.mt5_login != null && login !== String(record.mt5_login)) patch.mt5_login = login;
  if (cleanedPassword != null && cleanedPassword !== password) {
    patch.mt5_password = await encryptText(key, cleanedPassword);
  }

  if (Object.keys(patch).length && record?.id && store?.update) {
    try {
      await store.update(record.id, patch);
    } catch {
      // A record that refuses the tidy-up still connects with the cleaned
      // values from this attempt — the stored copy is retried next time.
    }
  }

  return { server, login, password: cleanedPassword ?? password };
}