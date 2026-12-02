import importlib.util
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

definition=importlib.util.spec_from_file_location('owner_terminal',Path(__file__).with_name('owner-terminal.py'))
terminal=importlib.util.module_from_spec(definition);definition.loader.exec_module(terminal)


class OwnerTerminalTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.home=Path(self.tmp.name);self.root=self.home/'codex-desktop/owner-terminals/test';self.root.mkdir(parents=True,mode=0o700)
        self.env=patch.dict(os.environ,{'XDG_STATE_HOME':str(self.home)});self.env.start();self.addCleanup(self.env.stop)
        self.file=self.root/'request.json'
        self.value=dict(schemaVersion=1,title='Owned terminal',cwd=str(self.home),argv=['/usr/bin/printf','harmless\n'],sudo=False,keepAlive=False,holdSeconds=0)
        self.write()

    def write(self):
        self.file.write_text(json.dumps(self.value));self.file.chmod(0o600)

    def test_request_rejects_aliases_nonprivate_files_relative_commands_and_implicit_keepalive(self):
        self.assertEqual(terminal.request(self.file)[0],self.value)
        self.file.chmod(0o644)
        with self.assertRaises(ValueError):terminal.request(self.file)
        self.write();self.value['argv']=['printf','unbound'];self.write()
        with self.assertRaises(ValueError):terminal.request(self.file)
        self.value['argv']=['/usr/bin/printf'];self.value['keepAlive']=True;self.write()
        with self.assertRaises(ValueError):terminal.request(self.file)
        self.value['keepAlive']=False;self.write();alias=self.root/'alias.json';alias.symlink_to(self.file)
        with self.assertRaises(ValueError):terminal.request(alias)

    def test_authentication_uses_visible_tty_and_never_records_or_pipes_password(self):
        calls=[];codes=iter([1,0,0])
        def run(argv,**kwargs):calls.append((argv,kwargs));return SimpleNamespace(returncode=next(codes))
        self.assertTrue(terminal.authenticate(self.root,run=run))
        self.assertEqual(calls[1],([terminal.SUDO,'-v'],{}),'Owner types directly into inherited TTY')
        self.assertTrue((self.root/'auth-required.json').exists())
        self.assertTrue(all('-S' not in args for args,_ in calls))
        self.assertEqual(json.loads((self.root/'auth-required.json').read_text()),{'state':'OWNER_AUTHENTICATION_REQUIRED'})

    def test_cancelled_authentication_stops_and_fresh_auth_never_prompts(self):
        codes=iter([1,1]);calls=[]
        def run(argv,**kwargs):calls.append(argv);return SimpleNamespace(returncode=next(codes))
        self.assertFalse(terminal.authenticate(self.root,run=run));self.assertEqual(len(calls),2)
        (self.root/'auth-required.json').unlink();calls.clear()
        self.assertTrue(terminal.authenticate(self.root,run=lambda *a,**k:SimpleNamespace(returncode=0)))
        self.assertFalse((self.root/'auth-required.json').exists())

    def test_success_and_failure_are_exact_receipts_and_command_is_not_a_shell_string(self):
        terminal.record(self.root,'launch.json',dict(requestSha256=terminal.digest(self.file),toolSha256=terminal.digest(terminal.__file__)))
        fake=SimpleNamespace(pid=999999999,wait=lambda:7)
        with patch.object(terminal.os,'isatty',return_value=True),patch.object(terminal.os,'ttyname',return_value='/dev/pts/test'),\
             patch.object(terminal,'become_subreaper',return_value=True),\
             patch.object(terminal.subprocess,'Popen',return_value=fake) as spawn:
            self.assertEqual(terminal.execute(self.file),7)
        self.assertEqual(spawn.call_args.args[0],self.value['argv']);self.assertNotIn('shell',spawn.call_args.kwargs)
        result=json.loads((self.root/'result.json').read_text());self.assertEqual(result['state'],'OWNER_COMMAND_FAILED');self.assertEqual(result['exitCode'],7)

    def test_request_drift_and_missing_tty_block_before_command(self):
        terminal.record(self.root,'launch.json',dict(requestSha256='changed',toolSha256=terminal.digest(terminal.__file__)))
        with patch.object(terminal.subprocess,'Popen') as spawn:
            with self.assertRaisesRegex(ValueError,'Frozen'):terminal.execute(self.file)
            spawn.assert_not_called()

    def test_launch_is_exact_argv_and_cannot_duplicate_an_uncertain_session(self):
        with patch.object(terminal.subprocess,'Popen',return_value=SimpleNamespace(pid=999999999)) as spawn:
            terminal.launch(self.file)
            args=spawn.call_args.args[0]
            self.assertEqual(args[0],terminal.XTERM);self.assertIn('_run',args)
            self.assertEqual(args[-1],str(self.file));self.assertNotIn('shell',spawn.call_args.kwargs)
            with self.assertRaisesRegex(ValueError,'Already launched'):terminal.launch(self.file)
            self.assertEqual(spawn.call_count,1)

    def test_keepalive_stops_with_command_and_on_tty_drift(self):
        stop=SimpleNamespace(wait=lambda seconds:True)
        with patch.object(terminal.subprocess,'run') as run:
            terminal.keepalive(stop,self.root,'/dev/pts/test');run.assert_not_called()
        waits=iter([False,True]);stop=SimpleNamespace(wait=lambda seconds:next(waits))
        with patch.object(terminal.os,'ttyname',return_value='/dev/pts/other'),patch.object(terminal.subprocess,'run') as run:
            terminal.keepalive(stop,self.root,'/dev/pts/test');run.assert_not_called()
        self.assertTrue((self.root/'auth-refresh-stopped.json').exists())

    def test_missing_tty_and_auth_time_input_changes_never_start_the_command(self):
        terminal.record(self.root,'launch.json',dict(requestSha256=terminal.digest(self.file),toolSha256=terminal.digest(terminal.__file__)))
        with patch.object(terminal.os,'isatty',return_value=False),patch.object(terminal.subprocess,'Popen') as spawn:
            with self.assertRaisesRegex(ValueError,'visible terminal'):terminal.execute(self.file)
            spawn.assert_not_called()
        self.value['sudo']=True;self.write()
        (self.root/'launch.json').unlink();terminal.record(self.root,'launch.json',dict(requestSha256=terminal.digest(self.file),toolSha256=terminal.digest(terminal.__file__)))
        def auth(root):self.value['argv']=['/usr/bin/false'];self.write();return True
        with patch.object(terminal.os,'isatty',return_value=True),patch.object(terminal.os,'ttyname',return_value='/dev/pts/test'),\
             patch.object(terminal,'authenticate',side_effect=auth),patch.object(terminal.subprocess,'Popen') as spawn:
            with self.assertRaisesRegex(ValueError,'awaiting authentication'):terminal.execute(self.file)
            spawn.assert_not_called()


class OwnerTerminalDescendantTests(unittest.TestCase):
    """A visible terminal must stay attributable without retaining zombies."""

    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.home=Path(self.tmp.name);self.root=self.home/'codex-desktop/owner-terminals/test';self.root.mkdir(parents=True,mode=0o700)
        self.env=patch.dict(os.environ,{'XDG_STATE_HOME':str(self.home)});self.env.start();self.addCleanup(self.env.stop)
        self.file=self.root/'request.json'
        self.value=dict(schemaVersion=1,title='Owned terminal',cwd=str(self.home),argv=['/usr/bin/printf','harmless\n'],sudo=False,keepAlive=False,holdSeconds=0)
        self.file.write_text(json.dumps(self.value));self.file.chmod(0o600)

    def test_reaping_drains_adopted_zombies_and_reports_live_survivors(self):
        # Two exited descendants are adopted and reaped; one child is still alive.
        outcomes=iter([(101,0),(102,0)]+[(0,0)]*1000)
        survivors=[dict(pid=103,state='S')]
        reaped,left=terminal.reap_descendants(grace=0.05,waitpid=lambda *a:next(outcomes),
            children=lambda:survivors)
        self.assertEqual(reaped,2);self.assertEqual(left,survivors)

    def test_reaping_stops_immediately_when_there_are_no_children(self):
        calls=[]
        def none(*args):calls.append(args);raise ChildProcessError()
        reaped,left=terminal.reap_descendants(grace=5,waitpid=none,children=lambda:[])
        self.assertEqual((reaped,left),(0,[]));self.assertEqual(len(calls),1,'no grace wait without children')

    def test_a_live_survivor_is_recorded_rather_than_hidden(self):
        outcomes=iter([(0,0)]*1000)
        reaped,left=terminal.reap_descendants(grace=0.05,waitpid=lambda *a:next(outcomes),
            children=lambda:[dict(pid=7,state='S')])
        self.assertEqual(reaped,0);self.assertEqual(left,[dict(pid=7,state='S')])

    def test_execute_records_the_terminal_session_and_reap_outcome(self):
        terminal.record(self.root,'launch.json',dict(requestSha256=terminal.digest(self.file),toolSha256=terminal.digest(terminal.__file__)))
        fake=SimpleNamespace(pid=999999999,wait=lambda:0)
        with patch.object(terminal.os,'isatty',return_value=True),patch.object(terminal.os,'ttyname',return_value='/dev/pts/test'),\
             patch.object(terminal,'become_subreaper',return_value=True),\
             patch.object(terminal,'session_identity',return_value=dict(sid=4242,pgid=4242)),\
             patch.object(terminal,'reap_descendants',return_value=(3,[dict(pid=9,state='S')])),\
             patch.object(terminal.subprocess,'Popen',return_value=fake):
            self.assertEqual(terminal.execute(self.file),0)
        ready=json.loads((self.root/'ready.json').read_text())
        self.assertEqual((ready['sid'],ready['pgid']),(4242,4242),'the terminal session is attributable')
        result=json.loads((self.root/'result.json').read_text())
        self.assertEqual(result['state'],'OWNER_COMMAND_COMPLETED')
        self.assertTrue(result['subreaper'])
        self.assertEqual(result['reapedDescendants'],3)
        self.assertEqual(result['survivingDescendants'],[dict(pid=9,state='S')])

    def test_a_terminal_that_cannot_adopt_orphans_says_so_in_its_receipt(self):
        terminal.record(self.root,'launch.json',dict(requestSha256=terminal.digest(self.file),toolSha256=terminal.digest(terminal.__file__)))
        fake=SimpleNamespace(pid=999999999,wait=lambda:0)
        with patch.object(terminal.os,'isatty',return_value=True),patch.object(terminal.os,'ttyname',return_value='/dev/pts/test'),\
             patch.object(terminal,'become_subreaper',return_value=False),\
             patch.object(terminal,'reap_descendants',return_value=(0,[])),\
             patch.object(terminal.subprocess,'Popen',return_value=fake):
            self.assertEqual(terminal.execute(self.file),0)
        self.assertFalse(json.loads((self.root/'result.json').read_text())['subreaper'])


if __name__=='__main__':unittest.main()
