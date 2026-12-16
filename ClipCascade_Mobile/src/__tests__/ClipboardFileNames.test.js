import { disambiguateFileName } from '../ClipboardFileNames';

test('same basenames from different folders all get distinct names', () => {
  const used = new Set();
  expect(disambiguateFileName('report.pdf', used)).toBe('report.pdf');
  expect(disambiguateFileName('report.pdf', used)).toBe('report (1).pdf');
  expect(disambiguateFileName('report.pdf', used)).toBe('report (2).pdf');
  expect(disambiguateFileName('README', used)).toBe('README');
  expect(disambiguateFileName('README', used)).toBe('README (1)');
  expect(disambiguateFileName('.env', used)).toBe('.env');
  expect(disambiguateFileName('.env', used)).toBe('.env (1)');
});

test('a generated name never collides with a later real name', () => {
  const used = new Set();
  disambiguateFileName('a.txt', used);
  disambiguateFileName('a.txt', used); // a (1).txt
  expect(disambiguateFileName('a (1).txt', used)).toBe('a (1) (1).txt');
});
