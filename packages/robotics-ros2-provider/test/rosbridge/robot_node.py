"""A stand-in robot on a real ROS 2 graph.

/odom (nav_msgs/Odometry)                     published at 10 Hz; x grows while a goal runs
/battery_state (std_srvs/Trigger)             answers "battery 87%"
/navigate_to_pose (example_interfaces/action/Fibonacci) a stand-in goal: moves x by `order` steps
/emergency_stop (std_srvs/Trigger)            stops motion and counts the stops
"""
import threading
import time

import rclpy
from rclpy.action import ActionServer
from rclpy.executors import MultiThreadedExecutor
from rclpy.node import Node

from example_interfaces.action import Fibonacci
from nav_msgs.msg import Odometry
from std_srvs.srv import Trigger


class Robot(Node):
    def __init__(self):
        super().__init__("omega_test_robot")
        self.x = 0.0
        self.stops = 0
        self.lock = threading.Lock()
        self.odom = self.create_publisher(Odometry, "/odom", 10)
        self.create_timer(0.1, self.publish_odom)
        self.create_service(Trigger, "/battery_state", self.battery)
        self.create_service(Trigger, "/emergency_stop", self.emergency_stop)
        ActionServer(self, Fibonacci, "/navigate_to_pose", self.navigate)

    def publish_odom(self):
        msg = Odometry()
        msg.header.stamp = self.get_clock().now().to_msg()
        msg.header.frame_id = "odom"
        with self.lock:
            msg.pose.pose.position.x = self.x
        self.odom.publish(msg)

    def battery(self, _request, response):
        response.success = True
        response.message = "battery 87%"
        return response

    def emergency_stop(self, _request, response):
        with self.lock:
            self.stops += 1
            stops = self.stops
        response.success = True
        response.message = f"stopped ({stops} stop(s) so far)"
        return response

    def navigate(self, goal_handle):
        steps = max(1, min(int(goal_handle.request.order), 10))
        trail = []
        for _ in range(steps):
            with self.lock:
                self.x += 0.5
                trail.append(int(self.x * 10))
            time.sleep(0.05)
        goal_handle.succeed()
        result = Fibonacci.Result()
        result.sequence = trail
        return result


def main():
    rclpy.init()
    robot = Robot()
    executor = MultiThreadedExecutor()
    executor.add_node(robot)
    executor.spin()


if __name__ == "__main__":
    main()
