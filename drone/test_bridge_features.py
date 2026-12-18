"""Runnable checks for power module init, UDP link parsing, takeoff staging and blackbox."""
import argparse
import unittest
from unittest.mock import patch

from drone import pixhawk_bridge as pb


class FakeMav:
    def __init__(self):
        self.calls = []

    def command_long_send(self, *args):
        self.calls.append(("command_long", args))

    def mission_clear_all_send(self, *args):
        self.calls.append(("clear", args))

    def mission_count_send(self, *args):
        self.calls.append(("count", args))

    def param_set_send(self, *args):
        self.calls.append(("param_set", args))

    def param_request_read_send(self, *args):
        self.calls.append(("param_read", args))

    def heartbeat_send(self, *args):
        self.calls.append(("heartbeat", args))

    def set_mode_send(self, *args):
        self.calls.append(("set_mode", args))


class FakeMaster:
    target_system = 1
    target_component = 1

    def __init__(self, modes=None):
        self.mav = FakeMav()
        self._modes = modes or {"STABILIZE": 0, "AUTO": 3, "GUIDED": 4, "LOITER": 5}

    def mode_mapping(self):
        return self._modes


class BridgeFeatureTests(unittest.TestCase):
    def setUp(self):
        self.master = FakeMaster()
        pb.shared_context.update({
            "armed": False,
            "flight_mode": "STABILIZE",
            "gps_fix": 0,
            "gps_sats": 0,
            "allow_no_gps": False,
            "takeoff_alt": 5.0,
            "takeoff_seq": None,
            "mode_request": None,
            "mission_upload_phase": None,
            "uploading_mission": False,
            "pending_waypoints": [],
            "blackbox": [],
            "blackbox_last_at": 0.0,
        })
        pb.telemetry_data.update({"latitude": -6.2, "longitude": 106.8, "altitude": 0.0})
        self.log_patcher = patch.object(pb, "queue_web_log")
        self.queue_log = self.log_patcher.start()
        self.addCleanup(self.log_patcher.stop)

    def test_udp_port_shortcut(self):
        args = argparse.Namespace(port="COM8", udp_port=14550)
        conn, is_network = pb.resolve_connection(args)
        self.assertEqual(conn, "udpin:0.0.0.0:14550")
        self.assertTrue(is_network)

    def test_explicit_udp_port_strings(self):
        for raw, expected in (
            ("udp:14550", "udpin:0.0.0.0:14550"),
            ("udpin:0.0.0.0:14550", "udpin:0.0.0.0:14550"),
            ("udpout:192.168.4.1:14550", "udpout:192.168.4.1:14550"),
            ("tcp:192.168.4.1:5760", "tcp:192.168.4.1:5760"),
        ):
            conn, is_network = pb.resolve_connection(argparse.Namespace(port=raw, udp_port=None))
            self.assertEqual(conn, expected)
            self.assertTrue(is_network)

    def test_serial_port_stays_serial(self):
        conn, is_network = pb.resolve_connection(argparse.Namespace(port="COM8", udp_port=None))
        self.assertEqual(conn, "COM8")
        self.assertFalse(is_network)

    def test_takeoff_rejected_without_3d_fix(self):
        ok = pb.start_takeoff(self.master)
        self.assertFalse(ok)
        self.assertIsNone(pb.shared_context["takeoff_seq"])
        self.assertTrue(any("TAKEOFF DITOLAK" in c.args[0] for c in self.queue_log.call_args_list))

    def test_takeoff_waits_for_guided_before_sending_nav_takeoff(self):
        pb.shared_context["gps_fix"] = 3
        pb.shared_context["armed"] = True
        ok = pb.start_takeoff(self.master, 12.0)
        self.assertTrue(ok)

        # Step 1: GUIDED requested, NAV_TAKEOFF not sent yet.
        self.assertEqual(pb.shared_context["takeoff_seq"]["step"], "guided")
        takeoff_cmds = [c for c in self.master.mav.calls
                        if c[0] == "command_long" and c[1][2] == pb.mavutil.mavlink.MAV_CMD_NAV_TAKEOFF]
        self.assertEqual(takeoff_cmds, [])

        # FC still has not switched: advancing must not fire the takeoff.
        pb.advance_takeoff(self.master)
        takeoff_cmds = [c for c in self.master.mav.calls
                        if c[0] == "command_long" and c[1][2] == pb.mavutil.mavlink.MAV_CMD_NAV_TAKEOFF]
        self.assertEqual(takeoff_cmds, [])

        # FC confirms GUIDED -> NAV_TAKEOFF goes out with the requested altitude.
        pb.shared_context["flight_mode"] = "GUIDED"
        pb.advance_takeoff(self.master)
        takeoff_cmds = [c for c in self.master.mav.calls
                        if c[0] == "command_long" and c[1][2] == pb.mavutil.mavlink.MAV_CMD_NAV_TAKEOFF]
        self.assertEqual(len(takeoff_cmds), 1)
        self.assertAlmostEqual(takeoff_cmds[0][1][-1], 12.0)
        self.assertIsNone(pb.shared_context["takeoff_seq"])

    def test_arm_command_is_not_forced_by_default(self):
        pb.execute_command(self.master, "ARM")
        arm_calls = [c for c in self.master.mav.calls
                     if c[0] == "command_long"
                     and c[1][2] == pb.mavutil.mavlink.MAV_CMD_COMPONENT_ARM_DISARM]
        self.assertEqual(len(arm_calls), 1)
        self.assertEqual(arm_calls[0][1][4], 1)  # arm
        self.assertEqual(arm_calls[0][1][5], 0)  # no 21196 magic

    def test_power_module_init_sets_batt_monitor_and_calibration(self):
        pb.configure_power_module(self.master, {"BATT_VOLT_MULT": 10.6, "BATT_AMP_PERVLT": 18.0})
        names = [c[1][2].decode() for c in self.master.mav.calls if c[0] == "param_set"]
        self.assertIn("BATT_MONITOR", names)
        self.assertIn("BATT_VOLT_MULT", names)
        self.assertIn("BATT_AMP_PERVLT", names)
        # BATT_MONITOR must be written before the calibration parameters.
        self.assertEqual(names[0], "BATT_MONITOR")

    def test_set_batt_calibration_command_updates_context(self):
        pb.execute_command(self.master, "SET_BATT_CALIBRATION", {
            "volt_mult": 11.2, "amp_per_volt": 19.5, "capacity": 6000,
        })
        self.assertAlmostEqual(pb.shared_context["batt"]["BATT_VOLT_MULT"], 11.2)
        self.assertAlmostEqual(pb.shared_context["batt"]["BATT_AMP_PERVLT"], 19.5)
        self.assertAlmostEqual(pb.shared_context["batt"]["BATT_CAPACITY"], 6000.0)

    def test_blackbox_distance_sums_haversine_steps(self):
        samples = [
            {"latitude": -6.2000, "longitude": 106.8000},
            {"latitude": -6.2009, "longitude": 106.8000},  # ~100 m north
        ]
        dist = pb.blackbox_distance(samples)
        self.assertGreater(dist, 90)
        self.assertLess(dist, 110)

    def test_clearing_without_ack_is_not_stuck(self):
        pb.shared_context["pending_waypoints"] = [{"lat": -6.2, "lng": 106.8, "alt": 15}]
        pb.send_mission_count(self.master)
        self.assertEqual(pb.shared_context["mission_upload_phase"], "uploading")
        self.assertEqual(self.master.mav.calls[-1][0], "count")


if __name__ == "__main__":
    unittest.main()
