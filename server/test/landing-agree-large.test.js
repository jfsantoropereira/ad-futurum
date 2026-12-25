import test from 'node:test';
import { agree } from './landing-agree.js';

test('the manifest and the landing agree on what a hold of 151 pieces with eleven trucks leaves aboard', () => agree((hold) => hold === 14));
