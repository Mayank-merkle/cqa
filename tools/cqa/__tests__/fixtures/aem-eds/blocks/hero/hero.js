import { readBlockConfig } from '../../scripts/aem.js';
import { helper } from './hero-helper.js';

export default function decorate(block) {
  helper(block, readBlockConfig);
}
