// Shared 6-link articulated Mars rover (`adf/1`) fixture for CAD & export tests.

import { ADF1_FORMAT } from '../v3/contract.js';

export function makeSixLinkRoverAdf1() {
  return {
    format: ADF1_FORMAT,
    name: 'Ares 6-Link Rover',
    kind: 'vehicle',
    params: {
      wheel_r: 0.35,
      wheel_w: 0.24,
      track_half: 0.78,
      wheelbase_half: 0.85,
      boom_len: 1.1,
    },
    links: [
      {
        id: 'chassis',
        root: true,
        pos: [0, 0.65, 0],
        rot: [0, 0, 0],
        collision: { mode: 'coacd', max_hulls: 8, max_verts: 24 },
        solids: [
          {
            id: 'hull',
            material: 'aluminum',
            color: '#d9d6cf',
            cad: {
              op: 'boolean',
              mode: 'cut',
              a: {
                op: 'shell',
                thickness: 0.01,
                target: {
                  op: 'extrude',
                  plane: 'XZ',
                  depth: 0.28,
                  sketch: { kind: 'rounded_rect', size: [1.9, 1.05], radius: 0.05 },
                },
              },
              b: {
                op: 'box',
                pos: [0.5, 0.08, 0],
                size: [0.35, 0.2, 0.5],
              },
            },
          },
        ],
      },
      {
        id: 'wheel_fl',
        collision: { mode: 'primitive' },
        solids: [
          {
            id: 'rim_fl',
            material: 'aluminum',
            color: '#55565c',
            cad: { op: 'cylinder', radius: '$wheel_r', height: '$wheel_w', rot: [90, 0, 0] },
          },
        ],
      },
      {
        id: 'wheel_fr',
        collision: { mode: 'primitive' },
        solids: [
          {
            id: 'rim_fr',
            material: 'aluminum',
            color: '#55565c',
            cad: { op: 'cylinder', radius: '$wheel_r', height: '$wheel_w', rot: [90, 0, 0] },
          },
        ],
      },
      {
        id: 'wheel_rl',
        collision: { mode: 'primitive' },
        solids: [
          {
            id: 'rim_rl',
            material: 'aluminum',
            color: '#55565c',
            cad: { op: 'cylinder', radius: '$wheel_r', height: '$wheel_w', rot: [90, 0, 0] },
          },
        ],
      },
      {
        id: 'arm_boom',
        collision: { mode: 'subsolids' },
        solids: [
          {
            id: 'boom_beam',
            material: 'titanium',
            color: '#a9a39b',
            cad: {
              op: 'box',
              pos: [0.55, 0, 0],
              size: ['$boom_len', 0.1, 0.1],
            },
          },
        ],
      },
      {
        id: 'scoop_bucket',
        collision: { mode: 'subsolids', max_hulls: 8, max_verts: 24 },
        solids: [
          {
            id: 'bucket_walls',
            material: 'steel',
            color: '#8a8f96',
            cad: {
              op: 'boolean',
              mode: 'union',
              a: { op: 'box', pos: [0.2, -0.1, 0], size: [0.4, 0.02, 0.45] },
              b: [
                { op: 'box', pos: [0.01, 0, 0], size: [0.02, 0.22, 0.45] },
                { op: 'box', pos: [0.2, 0, 0.215], size: [0.4, 0.22, 0.02] },
                { op: 'box', pos: [0.2, 0, -0.215], size: [0.4, 0.22, 0.02] },
              ],
            },
          },
        ],
      },
    ],
    joints: [
      {
        id: 'j_wheel_fl',
        type: 'continuous',
        parent: 'chassis',
        child: 'wheel_fl',
        parent_pos: ['$wheelbase_half', -0.3, -0.78],
        axis: [0, 0, 1],
        stowed_q: 0,
        actuator: { mode: 'velocity', power_w: 1200, damping: 80, max_effort: 1800 },
      },
      {
        id: 'j_wheel_fr',
        type: 'continuous',
        parent: 'chassis',
        child: 'wheel_fr',
        parent_pos: ['$wheelbase_half', -0.3, '$track_half'],
        axis: [0, 0, 1],
        stowed_q: 0,
        actuator: { mode: 'velocity', power_w: 1200, damping: 80, max_effort: 1800 },
      },
      {
        id: 'j_wheel_rl',
        type: 'continuous',
        parent: 'chassis',
        child: 'wheel_rl',
        parent_pos: [-0.85, -0.3, -0.78],
        axis: [0, 0, 1],
        stowed_q: 0,
        actuator: { mode: 'velocity', power_w: 1200, damping: 80, max_effort: 1800 },
      },
      {
        id: 'j_arm_pitch',
        type: 'revolute',
        parent: 'chassis',
        child: 'arm_boom',
        parent_pos: [0.95, 0.16, 0],
        axis: [0, 0, 1],
        limits: [-45, 135],
        stowed_q: 120,
        joint_damping: 2.5,
        actuator: { mode: 'position', power_w: 900, stiffness: 4500, damping: 160, max_effort: 1500 },
      },
      {
        id: 'j_scoop_curl',
        type: 'revolute',
        parent: 'arm_boom',
        child: 'scoop_bucket',
        parent_pos: ['$boom_len', 0, 0],
        axis: [0, 0, 1],
        limits: [-90, 90],
        stowed_q: 80,
        joint_damping: 1.0,
        actuator: { mode: 'position', power_w: 500, stiffness: 2000, damping: 90, max_effort: 800 },
      },
    ],
    components: [
      { type: 'battery', link: 'chassis', pos: [-0.2, 0.02, 0], size: [0.8, 0.18, 0.6], chem: 'nmc' },
      { type: 'computer', link: 'chassis', pos: [0.25, 0.05, 0], size: [0.22, 0.12, 0.3] },
      { type: 'lidar', link: 'chassis', pos: [0.75, 0.22, 0] },
      { type: 'wheel_drive', link: 'wheel_fl', joint: 'j_wheel_fl', radius: '$wheel_r', width: '$wheel_w' },
      { type: 'scoop_edge', link: 'scoop_bucket', pos: [0.4, -0.1, 0], width: 0.45 },
    ],
  };
}
