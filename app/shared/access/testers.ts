// Testers: people the owner has asked to try the newest version. They are let straight in, are never billed and see
// the System 2 look (that last part is the TESTERS list in web/dist/index.html: keep the two lists the same).
// Matched on the sign-in email, so nothing needs running when they sign up. Remove an email to end their access.
export const TESTER_EMAILS = ['bobbygazal21@gmail.com'];
export const isTesterEmail = (email: any) => TESTER_EMAILS.includes(String(email || '').trim().toLowerCase());
