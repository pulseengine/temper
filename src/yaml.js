/**
 * The one place temper calls js-yaml. js-yaml 5 has no default export and
 * throws on input that holds no document (empty, blank or comments only),
 * where 4 returned undefined. loadYaml keeps 4's answer, so an empty
 * config.local.yml or dependabot.yml reads as "nothing" instead of an error.
 */
import * as yaml from 'js-yaml';

const BLANK_OR_COMMENT = /^\s*(#.*)?$/;

export function loadYaml(text, options) {
  if (typeof text === 'string' && text.split(/\r?\n/).every((l) => BLANK_OR_COMMENT.test(l))) return undefined;
  return yaml.load(text, options);
}

export function dumpYaml(value, options) {
  return yaml.dump(value, options);
}
