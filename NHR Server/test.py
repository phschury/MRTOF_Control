import os
import pty
import select
import socket
import subprocess
import unittest

ID = b'iseg Spezialelektronik GmbH,NR4260r,123456,1.0'


class Bridge(unittest.TestCase):
    def start(self, *options, identity=ID):
        self.master, slave = pty.openpty()
        self.addCleanup(os.close, self.master)
        self.addCleanup(os.close, slave)
        self.proc = subprocess.Popen(
            ['./nhr-server', '--device', os.ttyname(slave), '--port', '0', *options],
            stdout=subprocess.PIPE)
        self.addCleanup(self.proc.stdout.close)
        self.addCleanup(self.proc.wait, 2)
        self.addCleanup(self.proc.terminate)
        self.respond(b'*IDN?', identity)
        if identity != ID:
            return
        self.assertTrue(select.select([self.proc.stdout], [], [], 3)[0])
        self.port = int(self.proc.stdout.readline().split(b':')[-1])
        self.connect()

    def connect(self):
        self.sock = socket.create_connection(('127.0.0.1', self.port), timeout=3)
        self.addCleanup(self.sock.close)
        self.stream = self.sock.makefile('rb')
        self.addCleanup(self.stream.close)

    def respond(self, command, reply):
        data = b''
        while not data.endswith(b'\n'):
            self.assertTrue(select.select([self.master], [], [], 3)[0])
            data += os.read(self.master, 1024)
        self.assertEqual(data, command + b'\r\n')
        os.write(self.master, data[:2])
        os.write(self.master, data[2:] + reply + b'\r\n')

    def test_monitor(self):
        self.start()
        self.sock.sendall(b':VOLT ON,(@1)\n*IDN?;*RST\n:MEAS:')
        self.assertEqual(self.stream.readline(), b'ERR read-only\n')
        self.assertTrue(self.stream.readline().startswith(b'ERR'))
        self.sock.sendall(b'VOLT? (@0-3)\r\n:READ:CHAN:STAT? (@0)\n')
        self.respond(b':MEAS:VOLT? (@0-3)', b'1V,2V,3V,4V')
        self.respond(b':READ:CHAN:STAT? (@0)', b'152')
        self.assertEqual(self.stream.readline(), b'1V,2V,3V,4V\n')
        self.assertEqual(self.stream.readline(), b'152\n')

    def test_write_and_reconnect(self):
        self.start('--allow-writes')
        self.sock.sendall(b':VOLT 10,(@1)\n')
        self.respond(b':VOLT 10,(@1);*OPC?', b'1')
        self.assertEqual(self.stream.readline(), b'1\n')
        self.sock.sendall(b'*IDN?\r*RST\n')
        try:
            self.assertEqual(self.stream.readline(), b'')
        except ConnectionResetError:
            pass  # Unread trailing bytes can cause TCP reset.
        self.connect()
        self.sock.sendall(b'*IDN?\n')
        self.respond(b'*IDN?', ID)
        self.assertEqual(self.stream.readline(), ID + b'\n')

    def test_busy(self):
        self.start()
        self.sock.sendall(b'*IDN?\n')
        self.respond(b'*IDN?', ID)
        self.assertEqual(self.stream.readline(), ID + b'\n')
        with socket.create_connection(('127.0.0.1', self.port), timeout=2) as second:
            self.assertEqual(second.recv(32), b'ERR busy\n')

    def test_bad_echo(self):
        self.start()
        self.sock.sendall(b'*IDN?\n')
        self.assertTrue(select.select([self.master], [], [], 2)[0])
        os.write(self.master, b'wrong\r\n')
        self.assertIn(b'outcome unknown', self.stream.readline())
        self.assertEqual(self.proc.wait(2), 1)

    def test_wrong_device(self):
        self.start(identity=b'other device')
        self.assertEqual(self.proc.wait(2), 1)


if __name__ == '__main__':
    unittest.main()
