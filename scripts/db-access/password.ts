import crypto from 'crypto';

/** 192 random bits, in characters that a URL takes as they are. */
export function newPassword(): string {
    return crypto.randomBytes(24).toString('base64url');
}

/** The verifier that PostgreSQL stores for a password (RFC 5803), made here so that the password itself never goes into a statement. */
export function scramVerifier(password: string, salt = crypto.randomBytes(16), iterations = 4096): string {
    const hmac = (key: Buffer, text: string) => crypto.createHmac('sha256', key).update(text).digest();
    const salted = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
    const storedKey = crypto.createHash('sha256').update(hmac(salted, 'Client Key')).digest('base64');
    return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey}:${hmac(salted, 'Server Key').toString('base64')}`;
}
