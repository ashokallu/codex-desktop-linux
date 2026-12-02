import importlib.util
import json
import os
from pathlib import Path
import stat
import tarfile
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

definition=importlib.util.spec_from_file_location('preserve',Path(__file__).with_name('preserve-build-evidence.py'))
preserve=importlib.util.module_from_spec(definition);definition.loader.exec_module(preserve)


class PreservationTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name);home=self.root/'home';self.cache=home/'.cache/codex-desktop-dev';self.cache.mkdir(parents=True)
        self.owner=SimpleNamespace(pw_uid=os.getuid(),pw_gid=os.getgid(),pw_dir=str(home),pw_name='fixture')
        self.target=self.cache/'selected';self.target.mkdir();(self.target/'private').write_bytes(b'private evidence')
        (self.target/'private').chmod(0o600);(self.target/'link').symlink_to('private')
        os.link(self.target/'private',self.target/'hardlink')
        self.other=self.cache/'untouched';self.other.write_bytes(b'unrelated scratch')
        self.share=self.root/'share';self.share.mkdir();self.archive=self.share/'retained.tar.gz'
        self.request=self.root/'request.json'
        preserve.save(self.request,dict(uid=os.getuid(),cacheRoot=str(self.cache),targets=[str(self.target)],
            archive=str(self.archive),sharedMount=str(self.share)),os.getuid(),os.getgid())
        self.identity=patch.object(preserve.pwd,'getpwuid',return_value=self.owner);self.identity.start();self.addCleanup(self.identity.stop)
        self.mount=patch.object(preserve.os.path,'ismount',return_value=True);self.mount.start();self.addCleanup(self.mount.stop)

    def test_archive_verify_and_root_finalization_preserve_data_permissions_and_links(self):
        preserve.stage(self.request)
        self.assertTrue(self.target.exists());self.assertTrue(self.other.exists())
        with tarfile.open(self.archive) as archive:
            items={m.name:m for m in archive.getmembers()}
            self.assertEqual(items['selected/private'].mode,0o600)
            self.assertTrue(items['selected/link'].issym())
            self.assertTrue(any(m.islnk() for m in items.values()))
            self.assertEqual(archive.extractfile('selected/private').read(),b'private evidence')
        with self.assertRaises(PermissionError):preserve.finalize(self.request)
        with patch.object(preserve.os,'geteuid',return_value=0),patch.object(preserve,'live_audit') as audit:
            preserve.finalize(self.request);self.assertEqual(audit.call_count,2)
        self.assertFalse(self.target.exists());self.assertEqual(self.other.read_bytes(),b'unrelated scratch')
        self.assertEqual(preserve.load(self.root/'move-completed.json')['state'],'PRESERVED_ENTRIES_MOVED_TO_SHARED_DISK')

    def test_changed_source_and_archive_refuse_removal(self):
        preserve.stage(self.request);(self.target/'new').write_bytes(b'new evidence')
        with patch.object(preserve.os,'geteuid',return_value=0),patch.object(preserve,'live_audit'):
            with self.assertRaisesRegex(ValueError,'Source changed'):preserve.finalize(self.request)
        self.assertTrue(self.target.exists())
        with open(self.archive,'ab') as stream:stream.write(b'changed')
        with patch.object(preserve.os,'geteuid',return_value=0),patch.object(preserve,'live_audit'):
            with self.assertRaisesRegex(ValueError,'archive changed'):preserve.finalize(self.request)
        self.assertTrue(self.target.exists())

    def test_live_reference_audit_refusal_keeps_originals(self):
        preserve.stage(self.request)
        with patch.object(preserve.os,'geteuid',return_value=0),patch.object(preserve,'live_audit',side_effect=ValueError('live reference')):
            with self.assertRaisesRegex(ValueError,'live reference'):preserve.finalize(self.request)
        self.assertTrue(self.target.exists())

    def test_socket_exclusion_is_explicit_and_live_socket_table_blocks_removal(self):
        endpoint=self.target/'endpoint';os.mknod(endpoint,stat.S_IFSOCK|0o600)
        preserve.stage(self.request)
        receipt=preserve.load(self.root/'archive-verified.json')
        self.assertEqual(receipt['excludedEphemeralSockets'],['selected/endpoint'])
        with tarfile.open(self.archive) as archive:self.assertNotIn('selected/endpoint',archive.getnames())
        process=self.root/'proc/1';(process/'ns').mkdir(parents=True);(process/'net').mkdir()
        (process/'ns/net').write_bytes(b'namespace')
        (process/'net/unix').write_text('header\n0: 1 0 10000 1 01 123 '+str(endpoint)+'\n')
        with self.assertRaisesRegex(ValueError,'live Unix socket'):
            preserve.assert_no_live_sockets([self.target],self.root/'proc')


if __name__=='__main__':unittest.main()
