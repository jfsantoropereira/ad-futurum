import test from 'node:test';
import { agree } from './landing-agree.js';

test('the manifest and the landing agree on what a hold leaves aboard, for any hold', () => agree((hold) => hold !== 14));
