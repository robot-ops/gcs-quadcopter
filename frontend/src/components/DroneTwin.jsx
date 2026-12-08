import { useEffect, useRef, useState } from "react";
import { useTelemetry } from "../context/TelemetryContext";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { Loader2 } from "lucide-react";
import { normalizeHeading, headingDegrees } from "../utils/heading";

// The drone.glb model is a blended-wing VTOL whose pusher propeller + spinner
// sit at +X, so the nose actually points along -X (left/right halves mirror
// across Z=0). All attitude math below assumes the group's +X axis is the
// nose, so the model is mounted inside a pivot rotated 180° around Y
// (MODEL_PIVOT_Y). That makes the group frame +X = nose, +Y = up, +Z = right.
// In the Three.js scene we treat world -Z as north and +X as east, so a 0°
// heading needs the group rotated +90° around Y to point the nose north.
const MODEL_NOSE_OFFSET = Math.PI / 2;
const MODEL_PIVOT_Y = Math.PI;
const Y_AXIS = new THREE.Vector3(0, 1, 0);
const Z_AXIS = new THREE.Vector3(0, 0, 1);
const X_AXIS = new THREE.Vector3(1, 0, 0);

export default function DroneTwin() {
  const { currentTelemetry, droneState } = useTelemetry();
  const containerRef = useRef(null);
  const [modelLoading, setModelLoading] = useState(true);

  // References for Three.js objects to access outside initialization
  const droneGroupRef = useRef(new THREE.Group());
  const propellersRef = useRef([]);
  const targetYRef = useRef(-0.8);
  const northNeedleRef = useRef(null);

  // Synchronize Roll, Pitch, Yaw rotation in degrees -> radians
  useEffect(() => {
    if (!droneGroupRef.current) return;

    // Body axes for this model: +X = nose, +Y = up, +Z = right.
    // Yaw (compass heading) is applied around world Y, pitch around the body
    // lateral axis (+Z) and roll around the longitudinal axis (+X).
    const rollRad = (currentTelemetry?.roll || 0) * (Math.PI / 180);
    const pitchRad = (currentTelemetry?.pitch || 0) * (Math.PI / 180);
    const yawRad = normalizeHeading(currentTelemetry?.yaw) * (Math.PI / 180);

    const qYaw = new THREE.Quaternion().setFromAxisAngle(Y_AXIS, MODEL_NOSE_OFFSET - yawRad);
    const qPitch = new THREE.Quaternion().setFromAxisAngle(Z_AXIS, pitchRad);
    const qRoll = new THREE.Quaternion().setFromAxisAngle(X_AXIS, rollRad);

    // Roll first, then pitch, then yaw (world-relative heading last).
    droneGroupRef.current.quaternion.copy(qYaw).multiply(qPitch).multiply(qRoll);
  }, [currentTelemetry?.roll, currentTelemetry?.pitch, currentTelemetry?.yaw]);

  // Synchronize Altitude position mapping
  useEffect(() => {
    const rawAlt = currentTelemetry?.altitude || 0.0;
    // Map altitude (0m -> 30m+) to visual Y height (-0.8 on ground to 1.2 in air)
    const targetY = Math.min(1.2, -0.8 + (rawAlt / 15.0) * 1.5);
    targetYRef.current = targetY;
  }, [currentTelemetry?.altitude]);

  useEffect(() => {
    if (!containerRef.current) return;

    // 1. Scene setup
    const scene = new THREE.Scene();
    scene.background = null; // transparent background

    // 2. Camera setup
    const width = containerRef.current.clientWidth || 400;
    const height = containerRef.current.clientHeight || 300;
    const camera = new THREE.PerspectiveCamera(45, width / height, 0.1, 1000);
    camera.position.set(2.5, 1.8, 4.0);

    // 3. Renderer setup
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setSize(width, height);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.shadowMap.enabled = false;

    // Clear container to avoid duplicate canvas elements in React StrictMode/HMR
    if (containerRef.current) {
      containerRef.current.innerHTML = "";
      containerRef.current.appendChild(renderer.domElement);
    }

    // 4. Lights
    const ambientLight = new THREE.AmbientLight(0xffffff, 2.0);
    scene.add(ambientLight);

    const hemiLight = new THREE.HemisphereLight(0xffffff, 0x444444, 1.5);
    hemiLight.position.set(0, 20, 0);
    scene.add(hemiLight);

    const dirLight = new THREE.DirectionalLight(0xffffff, 2.0);
    dirLight.position.set(5, 8, 5);
    scene.add(dirLight);

    const fillLight = new THREE.DirectionalLight(0xffffff, 1.0);
    fillLight.position.set(-5, -2, -5);
    scene.add(fillLight);

    const pointLight = new THREE.PointLight(0xf59e0b, 2.0, 10);
    pointLight.position.set(0, 1.5, 0);
    scene.add(pointLight);

    // Ground plane grid (custom matching GCS theme)
    const gridHelper = new THREE.GridHelper(10, 12, 0xd97706, 0xe7e5e4);
    gridHelper.position.y = -0.8;
    scene.add(gridHelper);

    // 3D North arrow & cardinal labels (N/E/S/W) on the ground plane (-Z = North)
    const northArrowDir = new THREE.Vector3(0, 0, -1);
    const northArrow = new THREE.ArrowHelper(
      northArrowDir,
      new THREE.Vector3(0, -0.78, -1.8),
      1.6,
      0xd97706,
      0.45,
      0.32
    );
    scene.add(northArrow);

    const makeCardinalLabel = (text, color, pos) => {
      const canvas = document.createElement("canvas");
      canvas.width = 128;
      canvas.height = 128;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = color;
      ctx.font = "bold 84px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(text, 64, 64);
      const tex = new THREE.CanvasTexture(canvas);
      const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false });
      const sprite = new THREE.Sprite(mat);
      sprite.position.set(pos[0], pos[1], pos[2]);
      sprite.scale.set(0.8, 0.8, 1);
      scene.add(sprite);
    };
    makeCardinalLabel("N", "#d97706", [0, -0.55, -4.1]);
    makeCardinalLabel("E", "#78716c", [4.1, -0.55, 0]);
    makeCardinalLabel("S", "#78716c", [0, -0.55, 4.1]);
    makeCardinalLabel("W", "#78716c", [-4.1, -0.55, 0]);

    // Shadow catcher invisible plane
    const planeGeom = new THREE.PlaneGeometry(10, 10);
    const planeMat = new THREE.ShadowMaterial({ opacity: 0.15 });
    const planeMesh = new THREE.Mesh(planeGeom, planeMat);
    planeMesh.rotation.x = -Math.PI / 2;
    planeMesh.position.y = -0.8;
    scene.add(planeMesh);

    // Parent group for rotation & positioning
    const droneGroup = droneGroupRef.current;
    while (droneGroup.children.length > 0) {
      droneGroup.remove(droneGroup.children[0]);
    }
    droneGroup.position.set(0, -0.8, 0);
    scene.add(droneGroup);

    // Global exposure for debugging
    window.__THREE = THREE;
    window.__three_scene = scene;
    window.__three_droneGroup = droneGroup;

    // 5. Controls
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.05;
    controls.target.set(0, -0.4, 0);
    controls.maxPolarAngle = Math.PI / 2 + 0.05; // prevent looking below ground grid
    controls.minDistance = 1.0;
    controls.maxDistance = 8.0;

    // Helper: Build procedural quadcopter fallback
    const buildProceduralQuadcopter = () => {
      while (droneGroup.children.length > 0) {
        droneGroup.remove(droneGroup.children[0]);
      }
      const bodyGeom = new THREE.SphereGeometry(0.35, 32, 32);
      const bodyMat = new THREE.MeshStandardMaterial({ 
        color: 0x27272a, // zinc-800
        metalness: 0.85,
        roughness: 0.2
      });
      const bodyMesh = new THREE.Mesh(bodyGeom, bodyMat);
      bodyMesh.scale.set(1.3, 0.45, 1.3);
      droneGroup.add(bodyMesh);

      // Amber glass top canopy
      const canopyGeom = new THREE.SphereGeometry(0.22, 32, 32, 0, Math.PI*2, 0, Math.PI/2);
      const canopyMat = new THREE.MeshStandardMaterial({
        color: 0xd97706, // dark amber
        emissive: 0xf59e0b,
        emissiveIntensity: 0.4,
        transparent: true,
        opacity: 0.75,
        metalness: 0.9,
        roughness: 0.1
      });
      const canopyMesh = new THREE.Mesh(canopyGeom, canopyMat);
      canopyMesh.position.y = 0.1;
      droneGroup.add(canopyMesh);

      // Diagonally structured carbon rods (arms)
      const armMat = new THREE.MeshStandardMaterial({ color: 0x3f3f46, metalness: 0.9, roughness: 0.4 });
      const armLen = 1.0;
      const armThick = 0.06;
      const dirs = [
        { x: 1, z: 1 },
        { x: -1, z: 1 },
        { x: 1, z: -1 },
        { x: -1, z: -1 }
      ];

      dirs.forEach((dir) => {
        const armGeom = new THREE.CylinderGeometry(armThick, armThick, armLen, 12);
        const armMesh = new THREE.Mesh(armGeom, armMat);
        armMesh.rotation.x = Math.PI / 2;
        const angle = Math.atan2(dir.z, dir.x);
        armMesh.rotation.z = angle - Math.PI / 2;
        armMesh.position.set((dir.x * armLen) / 4, 0, (dir.z * armLen) / 4);
        droneGroup.add(armMesh);

        // Brushless Motor mount cylinders
        const motorGeom = new THREE.CylinderGeometry(0.09, 0.09, 0.18, 12);
        const motorMat = new THREE.MeshStandardMaterial({ color: 0x18181b, metalness: 0.95 });
        const motorMesh = new THREE.Mesh(motorGeom, motorMat);
        motorMesh.position.set((dir.x * armLen) / 2, 0.06, (dir.z * armLen) / 2);
        droneGroup.add(motorMesh);

        // Two-blade Props
        const propGeom = new THREE.BoxGeometry(0.65, 0.012, 0.06);
        const propMat = new THREE.MeshStandardMaterial({
          color: dir.x > 0 ? 0xd97706 : 0x71717a, // Front (+X nose): Amber, Back: Zinc grey
          transparent: true,
          opacity: 0.9
        });
        const propMesh = new THREE.Mesh(propGeom, propMat);
        propMesh.position.set((dir.x * armLen) / 2, 0.16, (dir.z * armLen) / 2);
        droneGroup.add(propMesh);
        propellersRef.current.push(propMesh);
      });
    };

    // Helper to process loaded GLTF scene safely
    const processLoadedModel = (gltf) => {
      console.log("processLoadedModel started. Node count:", gltf.scene ? gltf.scene.children.length : 0);
      try {
        const model = gltf.scene;

        // Hide default Blender Cube if present
        model.traverse((node) => {
          if (node.name === "Cube" || (node.isMesh && node.name.toLowerCase() === "cube")) {
            console.log("Hiding cube node:", node.name);
            node.visible = false;
          }
        });

        // Compute local bounding box BEFORE adding to parent scene
        model.position.set(0, 0, 0);
        model.rotation.set(0, 0, 0);
        model.scale.set(1, 1, 1);
        model.updateMatrixWorld(true);

        const box = new THREE.Box3().setFromObject(model);
        const center = new THREE.Vector3();
        const size = new THREE.Vector3();
        box.getCenter(center);
        box.getSize(size);
        console.log("Computed bounding box:", { min: box.min, max: box.max, center, size });

        // Compute scale factor dynamically (target scale size ~ 2.4 units)
        const maxDim = Math.max(size.x, size.y, size.z);
        let scale = 1.0;
        if (maxDim > 0) {
          scale = 2.4 / maxDim;
          model.scale.set(scale, scale, scale);
        }
        console.log("Computed scale factor:", scale);

        // Center model so its geometry center is strictly at (0, 0, 0)
        model.position.set(
          -center.x * scale,
          -center.y * scale,
          -center.z * scale
        );
        console.log("Centered model position:", model.position);

        // Helper to convert transparent/physical materials into robust MeshStandardMaterial
        const createStandardMat = (oldMat) => {
          let matColor = oldMat && oldMat.color ? oldMat.color.clone() : new THREE.Color(0xd4d4d8);
          if (matColor.r < 0.1 && matColor.g < 0.1 && matColor.b < 0.1) {
            matColor = new THREE.Color(0x3f3f46);
          }
          return new THREE.MeshStandardMaterial({
            color: matColor,
            metalness: 0.5,
            roughness: 0.3,
            side: THREE.DoubleSide
          });
        };

        // Convert transparent KHR transmission materials for SINGLE & MULTI-MATERIAL meshes
        propellersRef.current = [];
        let convertedMaterials = 0;
        model.traverse((node) => {
          if (node.isMesh && node.visible !== false) {
            node.frustumCulled = false; // Disable Frustum Culling so Three.js never discards meshes

            if (node.geometry) {
              node.geometry.computeBoundingBox();
              node.geometry.computeBoundingSphere();
            }

            // Convert transparent physical materials into robust standard materials
            if (Array.isArray(node.material)) {
              node.material = node.material.map((mat) => {
                convertedMaterials++;
                return createStandardMat(mat);
              });
            } else if (node.material) {
              convertedMaterials++;
              node.material = createStandardMat(node.material);
            }

            const lowerName = (node.name || "").toLowerCase();
            if (
              lowerName.includes("prop") ||
              lowerName.includes("rotor") ||
              lowerName.includes("blade") ||
              lowerName.includes("fan") ||
              lowerName.includes("propeller")
            ) {
              propellersRef.current.push(node);
            }
          }
        });
        console.log("Traversed meshes, converted materials:", convertedMaterials, "Propellers found:", propellersRef.current.length);

        // Mount the model nose-forward. The GLB nose points along -X while the
        // attitude math (and the procedural fallback) put the nose on +X, so
        // the model lives in a pivot rotated 180° around Y. This also fixes
        // pitch/roll: without it a nose-up command tilts the nose down.
        const modelPivot = new THREE.Group();
        modelPivot.name = "droneModelPivot";
        modelPivot.rotation.y = MODEL_PIVOT_Y;
        modelPivot.add(model);

        // Add model to droneGroup
        while (droneGroup.children.length > 0) {
          droneGroup.remove(droneGroup.children[0]);
        }
        droneGroup.add(modelPivot);
        
        console.log("Added model and test box to droneGroup. droneGroup children count:", droneGroup.children.length);
        setModelLoading(false);
      } catch (err) {
        console.error("Error processing GLTF model, using procedural fallback:", err);
        buildProceduralQuadcopter();
        setModelLoading(false);
      }
    };

    // 6. Loading Model GLTF / fallback
    const loader = new GLTFLoader();
    const modelUrl = `/drone.glb?v=${Date.now()}`;
    console.log("Initiating loader.load for:", modelUrl);

    loader.load(
      modelUrl,
      (gltf) => {
        console.log("Successfully loaded GLTF file!");
        processLoadedModel(gltf);
      },
      (xhr) => {
        console.log(`GLB loading progress: ${(xhr.loaded / xhr.total * 100).toFixed(1)}%`);
      },
      (err) => {
        console.error("Failed to load /drone.glb, rendering procedural quadcopter fallback:", err);
        buildProceduralQuadcopter();
        setModelLoading(false);
      }
    );

    // 7. Animation Loop
    let animationFrameId;
    const animate = () => {
      animationFrameId = requestAnimationFrame(animate);

      // Spin propellers based on active state speeds
      let spinSpeed = 0;
      if (droneState === "TAKEOFF" || droneState === "FLYING") {
        spinSpeed = 0.45;
      } else if (droneState === "LANDING") {
        spinSpeed = 0.28;
      } else if (droneState === "ARMED") {
        spinSpeed = 0.08;
      }

      propellersRef.current.forEach((prop, idx) => {
        if (prop && prop.rotation) {
          const rotationDirection = idx % 2 === 0 ? 1 : -1;
          prop.rotation.y += spinSpeed * rotationDirection;
        }
      });

      // Smoothly interpolate vertical position Y for height feedback
      const currentY = droneGroup.position.y;
      droneGroup.position.y += (targetYRef.current - currentY) * 0.08;

      // Project world north (0, 0, -1) onto the camera plane so the compass
      // badge keeps pointing at the real north while the operator orbits.
      camera.updateMatrixWorld();
      const camRightZ = camera.matrixWorld.elements[2];
      const camUpZ = camera.matrixWorld.elements[6];
      const northAngle = Math.atan2(-camRightZ, -camUpZ) * (180 / Math.PI);
      if (northNeedleRef.current) {
        northNeedleRef.current.style.transform = `rotate(${northAngle.toFixed(1)}deg)`;
      }

      controls.update();
      renderer.render(scene, camera);
    };
    animate();

    // Handle container resizing
    const handleResize = () => {
      if (!containerRef.current) return;
      const w = containerRef.current.clientWidth;
      const h = containerRef.current.clientHeight;
      if (w > 0 && h > 0) {
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        renderer.setSize(w, h);
      }
    };
    window.addEventListener("resize", handleResize);

    // Cleanup
    return () => {
      cancelAnimationFrame(animationFrameId);
      window.removeEventListener("resize", handleResize);
      if (containerRef.current && renderer.domElement) {
        containerRef.current.removeChild(renderer.domElement);
      }
      renderer.dispose();
    };
  }, [droneState]);

  return (
    <div className="w-full h-full relative flex items-center justify-center bg-radial from-amber-500/5 to-transparent rounded-xl overflow-hidden">
      {/* Live heading readout so the 3D twin can be checked against the compass. */}
      <div className="absolute top-2 left-2 z-10 flex items-center gap-1.5 rounded-lg bg-white/85 backdrop-blur px-2 py-1 border border-amber-500/20 shadow-sm pointer-events-none">
        <span className="text-[9px] font-bold uppercase tracking-widest text-stone-500 display-font">HDG</span>
        <span className="mono-font text-[11px] font-extrabold text-stone-800">{headingDegrees(currentTelemetry?.yaw)}°</span>
      </div>
      {/* World-fixed north indicator. The needle tracks real north on screen
          while the operator orbits the twin, so the 3D view always has a
          reference for which way the aircraft is actually pointing. */}
      <div className="absolute bottom-2 left-2 z-10 flex items-center gap-1.5 rounded-full bg-white/85 backdrop-blur pl-1 pr-2 py-1 border border-amber-500/25 shadow-sm pointer-events-none">
        <div className="relative w-7 h-7 rounded-full border border-amber-500/30 flex items-center justify-center">
          <div ref={northNeedleRef} className="absolute inset-0 flex items-start justify-center pt-0.5 will-change-transform">
            <svg width="8" height="12" viewBox="0 0 10 14" aria-hidden="true">
              <path d="M5 0 L9.5 13 L5 10.2 L0.5 13 Z" fill="#f59e0b" />
            </svg>
          </div>
        </div>
        <span className="text-[9px] font-bold uppercase tracking-widest text-stone-500 display-font">N</span>
      </div>
      {modelLoading && (
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-white/20 z-10">
          <Loader2 className="animate-spin text-amber-500 mb-2" size={32} />
          <span className="text-[11px] font-semibold text-stone-500 uppercase tracking-widest display-font">
            Loading Virtual Twin...
          </span>
        </div>
      )}
      <div ref={containerRef} className="w-full h-full z-0 cursor-grab active:cursor-grabbing" />
    </div>
  );
}