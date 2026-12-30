import unittest

from p2p.ice_candidate import dict_to_ice_candidate_line, parse_ice_candidate_line


class IceCandidateTests(unittest.TestCase):
    def test_reflexive_candidate_round_trips(self):
        line = (
            "candidate:842163049 1 udp 1677729535 203.0.113.7 46154 typ srflx "
            "raddr 192.168.1.10 rport 46154 generation 0 ufrag HoZP network-cost 999"
        )
        parsed = parse_ice_candidate_line(line)
        self.assertEqual(parsed["ip"], "203.0.113.7")
        self.assertEqual(parsed["port"], 46154)
        self.assertEqual(parsed["raddr"], "192.168.1.10")
        self.assertEqual(dict_to_ice_candidate_line(parsed), line)

    def test_line_without_candidate_prefix_is_rejected(self):
        with self.assertRaises(ValueError):
            parse_ice_candidate_line("1 1 udp 1 192.168.1.10 5000 typ host")


if __name__ == "__main__":
    unittest.main()
