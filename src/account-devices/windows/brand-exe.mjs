// Windows resolves the toast sender from the executable as well as its shortcut.
import { readFileSync, writeFileSync } from 'node:fs';
import { Data, NtExecutable, NtExecutableResource, Resource } from 'resedit';

const [input, icon, output, version] = process.argv.slice(2);
const exe = NtExecutable.from(readFileSync(input));
const resources = NtExecutableResource.from(exe);
const groups = Resource.IconGroupEntry.fromEntries(resources.entries);
const versions = Resource.VersionInfo.fromEntries(resources.entries);
const icons = Data.IconFile.from(readFileSync(icon)).icons.map(item => item.data);
if (!groups.length || !versions.length || !icons.length) throw Error('Missing Windows branding resources');

for (const { id, lang } of groups) {
  Resource.IconGroupEntry.replaceIconsForResource(resources.entries, id, lang, icons);
}
for (const info of versions) {
  const languages = info.getAllLanguagesForStringValues();
  if (!languages.length) throw Error('Missing Windows version strings');
  for (const language of languages) {
    info.setStringValues(language, {
      FileDescription: 'Telra',
      ProductName: 'Telra',
      CompanyName: 'Telra',
      InternalName: 'Telra.exe',
      OriginalFilename: 'Telra.exe',
    });
    info.setFileVersion(version, language.lang);
    info.setProductVersion(version, language.lang);
  }
  info.outputToResourceEntries(resources.entries);
}
resources.outputResource(exe);
writeFileSync(output, Buffer.from(exe.generate()));
