import { describe, expect, test } from 'bun:test';
import { signupSchema, verificationCredentialsSchema } from '../src/lib/validation';

const values = { username: 'ExampleUser', email: 'QA@example.test', password: 'ExamplePassword1' };

describe('signup and verification credentials', () => {
  test('requires matching passwords for signup', () => {
    expect(signupSchema.safeParse(values).success).toBe(false);
    const mismatch = signupSchema.safeParse({ ...values, confirmPassword: 'DifferentPassword1' });
    expect(mismatch.success).toBe(false);
    if (!mismatch.success) expect(mismatch.error.issues[0].path).toEqual(['confirmPassword']);
    expect(signupSchema.parse({ ...values, confirmPassword: values.password }).email).toBe('qa@example.test');
  });

  test('checks the hash limit in UTF-8 bytes', () => {
    const password = 'é'.repeat(37);
    expect(signupSchema.safeParse({ ...values, password, confirmPassword: password }).success).toBe(false);
  });

  test('resumes verification without asking for a new username', () => {
    const { email, password } = values;
    expect(verificationCredentialsSchema.safeParse({ email, password, confirmPassword: password }).success).toBe(true);
  });
});
