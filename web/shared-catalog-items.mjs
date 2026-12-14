// Distribution of the shared catalog item records; written by site-src/catalog/apply.mjs (spatial-interop) from assets.json.
export const SHARED_CATALOG_ITEMS = Object.freeze([
  {
    "key": "item-equip-hat",
    "label": "Wide-brim explorer hat",
    "url": "/assets/equip-hat.glb",
    "slot": "head",
    "attachment": {
      "schema": "osl-equipment-attachment/1",
      "glb": {
        "role": "head",
        "bone_lookup": "body.roles",
        "reference_rig": "actionforge",
        "reference_bone": "Head"
      },
      "vrm": {
        "humanoid_bone": "head"
      },
      "hanim": {
        "name": "osl_head_equipment_pt",
        "parent_segment": "skull",
        "parent_joint": "skullbase",
        "standard": "ISO/IEC 19774-1:2019",
        "project_defined_site": true,
        "transform": "inverse(parent_segment_in_avatar) * item_in_avatar",
        "child_transform": "identity"
      },
      "fit": {
        "mode": "worn",
        "hands": 0,
        "placement": {
          "anchor": "head",
          "rotation": [
            0,
            0,
            0,
            1
          ],
          "attach_point": [
            0,
            0.5,
            0
          ],
          "head_surface": {
            "crown_span": [
              0.84,
              0.84
            ],
            "clearance_m": 0.003
          }
        }
      },
      "evaluated_pose": {
        "frame": "avatar-holder",
        "units": "metres",
        "matrix": "column-major-4x4",
        "update": "after existing avatar step"
      }
    },
    "license": "CC0-1.0",
    "license_holder": "Open Spatial Lab (original asset made for the project)"
  },
  {
    "key": "item-equip-helmet",
    "label": "Iron helmet",
    "url": "/assets/equip-helmet.glb",
    "slot": "head",
    "attachment": {
      "schema": "osl-equipment-attachment/1",
      "glb": {
        "role": "head",
        "bone_lookup": "body.roles",
        "reference_rig": "actionforge",
        "reference_bone": "Head"
      },
      "vrm": {
        "humanoid_bone": "head"
      },
      "hanim": {
        "name": "osl_head_equipment_pt",
        "parent_segment": "skull",
        "parent_joint": "skullbase",
        "standard": "ISO/IEC 19774-1:2019",
        "project_defined_site": true,
        "transform": "inverse(parent_segment_in_avatar) * item_in_avatar",
        "child_transform": "identity"
      },
      "fit": {
        "mode": "worn",
        "hands": 0,
        "placement": {
          "anchor": "head",
          "rotation": [
            0.016261,
            0,
            0,
            0.999868
          ],
          "attach_point": [
            0,
            0.35,
            -0.025
          ],
          "scale_with": "head_width_m",
          "offset": {
            "up": {
              "measure": "head_height_m",
              "factor": 0.3933
            },
            "forward": {
              "measure": "head_depth_m",
              "factor": -0.0323
            },
            "right": {
              "measure": "head_width_m",
              "factor": 0
            }
          }
        },
        "scale_m_per_unit": 0.24
      },
      "evaluated_pose": {
        "frame": "avatar-holder",
        "units": "metres",
        "matrix": "column-major-4x4",
        "update": "after existing avatar step"
      }
    },
    "license": "CC0-1.0",
    "license_holder": "Open Spatial Lab (original asset made for the project)"
  },
  {
    "key": "item-equip-crown",
    "label": "Gold crown",
    "url": "/assets/equip-crown.glb",
    "slot": "head",
    "attachment": {
      "schema": "osl-equipment-attachment/1",
      "glb": {
        "role": "head",
        "bone_lookup": "body.roles",
        "reference_rig": "actionforge",
        "reference_bone": "Head"
      },
      "vrm": {
        "humanoid_bone": "head"
      },
      "hanim": {
        "name": "osl_head_equipment_pt",
        "parent_segment": "skull",
        "parent_joint": "skullbase",
        "standard": "ISO/IEC 19774-1:2019",
        "project_defined_site": true,
        "transform": "inverse(parent_segment_in_avatar) * item_in_avatar",
        "child_transform": "identity"
      },
      "fit": {
        "mode": "worn",
        "hands": 0,
        "placement": {
          "anchor": "head",
          "rotation": [
            0.016261,
            0,
            0,
            0.999868
          ],
          "attach_point": [
            0,
            0.6,
            0
          ],
          "scale_with": "head_width_m",
          "offset": {
            "up": {
              "measure": "head_height_m",
              "factor": 0.5868
            },
            "forward": {
              "measure": "head_depth_m",
              "factor": 0.0013
            },
            "right": {
              "measure": "head_width_m",
              "factor": 0
            }
          }
        },
        "scale_m_per_unit": 0.155
      },
      "evaluated_pose": {
        "frame": "avatar-holder",
        "units": "metres",
        "matrix": "column-major-4x4",
        "update": "after existing avatar step"
      }
    },
    "license": "CC0-1.0",
    "license_holder": "Open Spatial Lab (original asset made for the project)"
  },
  {
    "key": "item-equip-hammer",
    "label": "War hammer",
    "url": "/assets/equip-hammer.glb",
    "slot": "hand",
    "attachment": {
      "schema": "osl-equipment-attachment/1",
      "glb": {
        "role": "rightHand",
        "bone_lookup": "body.roles",
        "reference_rig": "actionforge",
        "reference_bone": "hand_r"
      },
      "vrm": {
        "humanoid_bone": "rightHand"
      },
      "hanim": {
        "name": "osl_right_hand_equipment_pt",
        "parent_segment": "r_carpal",
        "parent_joint": "r_radiocarpal",
        "standard": "ISO/IEC 19774-1:2019",
        "project_defined_site": true,
        "transform": "inverse(parent_segment_in_avatar) * item_in_avatar",
        "child_transform": "identity"
      },
      "fit": {
        "mode": "held",
        "hands": 1,
        "hand": "r",
        "stance": "sword_idle",
        "grip": {
          "clip": "sword_idle",
          "time": 0
        },
        "contacts": {
          "r": {
            "point": [
              0,
              0.25,
              0
            ],
            "grip_axis": [
              0,
              1,
              0
            ],
            "forward_axis": [
              1,
              0,
              0
            ]
          }
        },
        "placement": {
          "anchor": "hand",
          "contact_on_hand": "hollow"
        },
        "scale": 0.4
      },
      "evaluated_pose": {
        "frame": "avatar-holder",
        "units": "metres",
        "matrix": "column-major-4x4",
        "update": "after existing avatar step"
      }
    },
    "license": "CC0-1.0",
    "license_holder": "Open Spatial Lab (original asset made for the project)"
  },
  {
    "key": "item-equip-torch",
    "label": "Torch",
    "url": "/assets/equip-torch.glb",
    "slot": "hand",
    "attachment": {
      "schema": "osl-equipment-attachment/1",
      "glb": {
        "role": "leftHand",
        "bone_lookup": "body.roles",
        "reference_rig": "actionforge",
        "reference_bone": "hand_l"
      },
      "vrm": {
        "humanoid_bone": "leftHand"
      },
      "hanim": {
        "name": "osl_left_hand_equipment_pt",
        "parent_segment": "l_carpal",
        "parent_joint": "l_radiocarpal",
        "standard": "ISO/IEC 19774-1:2019",
        "project_defined_site": true,
        "transform": "inverse(parent_segment_in_avatar) * item_in_avatar",
        "child_transform": "identity"
      },
      "fit": {
        "mode": "held",
        "hands": 1,
        "hand": "l",
        "stance": "idle_torch_loop",
        "grip": {
          "clip": "idle_torch_loop",
          "time": 0
        },
        "contacts": {
          "l": {
            "point": [
              0,
              0.3,
              0
            ],
            "grip_axis": [
              0,
              1,
              0
            ],
            "forward_axis": [
              0,
              0,
              1
            ]
          }
        },
        "placement": {
          "anchor": "hand",
          "contact_on_hand": "hollow"
        },
        "scale": 0.35
      },
      "evaluated_pose": {
        "frame": "avatar-holder",
        "units": "metres",
        "matrix": "column-major-4x4",
        "update": "after existing avatar step"
      }
    },
    "license": "CC0-1.0",
    "license_holder": "Open Spatial Lab (original asset made for the project)"
  },
  {
    "key": "item-equip-shield",
    "label": "Round shield",
    "url": "/assets/equip-shield.glb",
    "slot": "hand",
    "attachment": {
      "schema": "osl-equipment-attachment/1",
      "glb": {
        "role": "leftHand",
        "bone_lookup": "body.roles",
        "reference_rig": "actionforge",
        "reference_bone": "hand_l"
      },
      "vrm": {
        "humanoid_bone": "leftHand"
      },
      "hanim": {
        "name": "osl_left_hand_equipment_pt",
        "parent_segment": "l_carpal",
        "parent_joint": "l_radiocarpal",
        "standard": "ISO/IEC 19774-1:2019",
        "project_defined_site": true,
        "transform": "inverse(parent_segment_in_avatar) * item_in_avatar",
        "child_transform": "identity"
      },
      "fit": {
        "mode": "held",
        "hands": 1,
        "hand": "l",
        "stance": "idle_shield_loop",
        "grip": {
          "clip": "idle_shield_loop",
          "time": 0
        },
        "contacts": {
          "l": {
            "point": [
              0,
              0,
              0.165
            ],
            "grip_axis": [
              0,
              1,
              0
            ],
            "forward_axis": [
              1,
              0,
              0
            ]
          }
        },
        "placement": {
          "anchor": "hand",
          "contact_on_hand": "hollow"
        },
        "scale": 0.38
      },
      "evaluated_pose": {
        "frame": "avatar-holder",
        "units": "metres",
        "matrix": "column-major-4x4",
        "update": "after existing avatar step"
      }
    },
    "license": "CC0-1.0",
    "license_holder": "Open Spatial Lab (original asset made for the project)"
  },
  {
    "key": "item-equip-mug",
    "label": "Tankard",
    "url": "/assets/equip-mug.glb",
    "slot": "hand",
    "attachment": {
      "schema": "osl-equipment-attachment/1",
      "glb": {
        "role": "leftHand",
        "bone_lookup": "body.roles",
        "reference_rig": "actionforge",
        "reference_bone": "hand_l"
      },
      "vrm": {
        "humanoid_bone": "leftHand"
      },
      "hanim": {
        "name": "osl_left_hand_equipment_pt",
        "parent_segment": "l_carpal",
        "parent_joint": "l_radiocarpal",
        "standard": "ISO/IEC 19774-1:2019",
        "project_defined_site": true,
        "transform": "inverse(parent_segment_in_avatar) * item_in_avatar",
        "child_transform": "identity"
      },
      "fit": {
        "mode": "held",
        "hands": 1,
        "hand": "l",
        "stance": "idle_torch_loop",
        "grip": {
          "clip": "consume",
          "time": 0.6667
        },
        "contacts": {
          "l": {
            "point": [
              0.35,
              0.3,
              0
            ],
            "grip_axis": [
              0,
              1,
              0
            ],
            "forward_axis": [
              -1,
              0,
              0
            ]
          }
        },
        "placement": {
          "anchor": "hand",
          "contact_on_hand": "hollow"
        },
        "scale": 0.28
      },
      "evaluated_pose": {
        "frame": "avatar-holder",
        "units": "metres",
        "matrix": "column-major-4x4",
        "update": "after existing avatar step"
      }
    },
    "license": "CC0-1.0",
    "license_holder": "Open Spatial Lab (original asset made for the project)"
  },
  {
    "key": "item-airport-glasses",
    "label": "Glasses",
    "url": "/assets/actionforge/items/airport/glasses.glb",
    "slot": "face",
    "attachment": {
      "schema": "osl-equipment-attachment/1",
      "glb": {
        "role": "head",
        "bone_lookup": "body.roles",
        "reference_rig": "actionforge",
        "reference_bone": "Head"
      },
      "vrm": {
        "humanoid_bone": "head"
      },
      "hanim": {
        "name": "osl_head_equipment_pt",
        "parent_segment": "skull",
        "parent_joint": "skullbase",
        "standard": "ISO/IEC 19774-1:2019",
        "project_defined_site": true,
        "transform": "inverse(parent_segment_in_avatar) * item_in_avatar",
        "child_transform": "identity"
      },
      "fit": {
        "mode": "worn",
        "hands": 0,
        "placement": {
          "anchor": "head",
          "rule": "face",
          "rotation": [
            0,
            0,
            0,
            1
          ],
          "attach_point": [
            0,
            0,
            0
          ],
          "face": {
            "clearance_m": 0.003,
            "max_scale_x": 2,
            "frame": [
              [
                0,
                0.005,
                0.005,
                0.0156,
                0.0025
              ],
              [
                0.005,
                0.01,
                -0.0059,
                0.0175,
                0.0009
              ],
              [
                0.01,
                0.015,
                -0.0159,
                0.0209,
                0.0001
              ],
              [
                0.015,
                0.02,
                -0.0206,
                0.0219,
                -0.0003
              ],
              [
                0.02,
                0.025,
                -0.0219,
                0.0226,
                -0.0005
              ],
              [
                0.025,
                0.03,
                -0.0227,
                0.0231,
                -0.0007
              ],
              [
                0.03,
                0.035,
                -0.0231,
                0.0232,
                -0.0009
              ],
              [
                0.035,
                0.04,
                -0.023,
                0.0231,
                -0.0012
              ],
              [
                0.04,
                0.045,
                -0.0232,
                0.0231,
                -0.0008
              ],
              [
                0.045,
                0.05,
                -0.023,
                0.0228,
                -0.0016
              ],
              [
                0.05,
                0.055,
                -0.0223,
                0.0222,
                -0.0023
              ],
              [
                0.055,
                0.06,
                -0.0214,
                0.0216,
                -0.0037
              ],
              [
                0.06,
                0.065,
                -0.0169,
                0.0209,
                -0.0061
              ],
              [
                0.065,
                0.07,
                -0.0036,
                0.0198,
                -0.0056
              ]
            ],
            "arm": {
              "inner_half_m": 0.0828,
              "y": [
                0.006,
                0.017
              ],
              "z": [
                -0.0216,
                -0.145
              ]
            }
          }
        },
        "scale": 1,
        "scale_m_per_unit": 1
      },
      "evaluated_pose": {
        "frame": "avatar-holder",
        "units": "metres",
        "matrix": "column-major-4x4",
        "update": "after existing avatar step"
      }
    },
    "license": "CC0-1.0",
    "license_holder": "Open Spatial Lab (original asset made for the project)"
  },
  {
    "key": "item-airport-backpack",
    "label": "Backpack",
    "url": "/assets/actionforge/items/airport/backpack.glb",
    "slot": "back",
    "attachment": {
      "schema": "osl-equipment-attachment/1",
      "glb": {
        "role": "upperChest",
        "bone_lookup": "body.roles",
        "reference_rig": "actionforge",
        "reference_bone": "spine_03"
      },
      "vrm": {
        "humanoid_bone": "upperChest"
      },
      "hanim": {
        "name": "osl_upper_chest_equipment_pt",
        "parent_segment": "t6",
        "parent_joint": "vt6",
        "standard": "ISO/IEC 19774-1:2019",
        "project_defined_site": true,
        "transform": "inverse(parent_segment_in_avatar) * item_in_avatar",
        "child_transform": "identity"
      },
      "fit": {
        "mode": "worn",
        "hands": 0,
        "placement": {
          "anchor": "back",
          "rotation": [
            0,
            1,
            0,
            0
          ],
          "attach_point": [
            0,
            0,
            0
          ],
          "back": {
            "parts": [
              "upperChest",
              "chest"
            ],
            "clearance_m": 0.01
          }
        },
        "scale": 1,
        "scale_m_per_unit": 1
      },
      "evaluated_pose": {
        "frame": "avatar-holder",
        "units": "metres",
        "matrix": "column-major-4x4",
        "update": "after existing avatar step"
      }
    },
    "license": "CC0-1.0",
    "license_holder": "Open Spatial Lab (original asset made for the project)"
  },
  {
    "key": "item-airport-tablet",
    "label": "Tablet",
    "url": "/assets/actionforge/items/airport/tablet.glb",
    "slot": "twoHands",
    "attachment": {
      "schema": "osl-equipment-attachment/1",
      "glb": {
        "role": "upperChest",
        "bone_lookup": "body.roles",
        "reference_rig": "actionforge",
        "reference_bone": "spine_03"
      },
      "vrm": {
        "humanoid_bone": "upperChest"
      },
      "hanim": {
        "name": "osl_upper_chest_equipment_pt",
        "parent_segment": "t6",
        "parent_joint": "vt6",
        "standard": "ISO/IEC 19774-1:2019",
        "project_defined_site": true,
        "transform": "inverse(parent_segment_in_avatar) * item_in_avatar",
        "child_transform": "identity"
      },
      "fit": {
        "mode": "held",
        "hands": 2,
        "hand": "r",
        "stance": "walk_carry_loop",
        "grip": {
          "clip": "walk_carry_loop",
          "time": 0
        },
        "contacts": {
          "l": {
            "point": [
              -0.13,
              0,
              0
            ],
            "grip_axis": [
              0,
              1,
              0
            ],
            "forward_axis": [
              0,
              0,
              -1
            ]
          },
          "r": {
            "point": [
              0.13,
              0,
              0
            ],
            "grip_axis": [
              0,
              1,
              0
            ],
            "forward_axis": [
              0,
              0,
              -1
            ]
          }
        },
        "placement": {
          "anchor": "upperChest",
          "contact_on_hand": "palm",
          "rotation": [
            0,
            0.887011,
            0.461749,
            0
          ],
          "clear_of_torso_m": 0.17,
          "offset": {
            "up": {
              "measure": "torso_height_m",
              "factor": -0.10484
            }
          }
        },
        "scale": 1
      },
      "evaluated_pose": {
        "frame": "avatar-holder",
        "units": "metres",
        "matrix": "column-major-4x4",
        "update": "after existing avatar step"
      }
    },
    "license": "CC0-1.0",
    "license_holder": "Open Spatial Lab (original asset made for the project)"
  },
  {
    "key": "item-airport-badge",
    "label": "Name badge",
    "url": "/assets/actionforge/items/airport/badge.glb",
    "slot": "chest",
    "attachment": {
      "schema": "osl-equipment-attachment/1",
      "glb": {
        "role": "upperChest",
        "bone_lookup": "body.roles",
        "reference_rig": "actionforge",
        "reference_bone": "spine_03"
      },
      "vrm": {
        "humanoid_bone": "upperChest"
      },
      "hanim": {
        "name": "osl_upper_chest_equipment_pt",
        "parent_segment": "t6",
        "parent_joint": "vt6",
        "standard": "ISO/IEC 19774-1:2019",
        "project_defined_site": true,
        "transform": "inverse(parent_segment_in_avatar) * item_in_avatar",
        "child_transform": "identity"
      },
      "fit": {
        "mode": "worn",
        "hands": 0,
        "placement": {
          "anchor": "chest",
          "side": "l",
          "rotation": [
            0,
            0,
            0,
            1
          ],
          "attach_point": [
            0,
            0,
            0
          ],
          "offset": {
            "right": {
              "measure": "torso_width_m",
              "factor": -0.22
            },
            "up": {
              "measure": "torso_height_m",
              "factor": 0.04
            }
          },
          "chest": {
            "parts": [
              "upperChest",
              "chest"
            ],
            "clearance_m": 0.002,
            "rear_z_m": -0.0025
          }
        },
        "scale": 1,
        "scale_m_per_unit": 1
      },
      "evaluated_pose": {
        "frame": "avatar-holder",
        "units": "metres",
        "matrix": "column-major-4x4",
        "update": "after existing avatar step"
      }
    },
    "license": "CC0-1.0",
    "license_holder": "Open Spatial Lab (original asset made for the project)"
  }
]);
