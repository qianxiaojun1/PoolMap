#!/usr/bin/env python3
import argparse
import hashlib
import json
from pathlib import Path
import math
import sys

import numpy as np
from scipy.interpolate import splprep, splev
from scipy.spatial import Delaunay, cKDTree
from scipy import sparse
from scipy.sparse.linalg import spsolve
from scipy.sparse.csgraph import connected_components
from scipy.optimize import minimize
from rasterizer import render, render_heightmap, render_top_view, unit
from visualize_pool import render_mesh_view


def points(raw, name):
    try:
        a = np.asarray(raw, dtype=float)
    except (ValueError, TypeError):
        raise ValueError(f'{name}: expected numeric [x,y] coordinates')
    if a.ndim != 2 or a.shape[1] != 2 or len(a) < 3 or not np.isfinite(a).all():
        raise ValueError(f'{name}: requires at least 3 finite [x,y] points')
    a = a[np.r_[True, np.linalg.norm(np.diff(a, axis=0),axis=1)>1e-8]]
    if np.linalg.norm(a[0]-a[-1])<1e-8:
        a = a[:-1]
    if len(a)<3 or abs(area(a))<1e-9:
        raise ValueError(f'{name}: contour has zero area')
    return a


def area(a):
    return .5*np.sum(a[:,0]*np.roll(a[:,1],-1)-np.roll(a[:,0],-1)*a[:,1])


def self_intersections(a):
    def orient(p,q,r): return np.cross(q-p,r-p)
    hits=[]; n=len(a)
    for i in range(n):
        p,q=a[i],a[(i+1)%n]
        for j in range(i+2,n):
            if (j+1)%n==i: continue
            r,s=a[j],a[(j+1)%n]
            if orient(p,q,r)*orient(p,q,s)<0 and orient(r,s,p)*orient(r,s,q)<0:
                hits.append((i,j))
    return hits


def inside(p, ring):
    p = np.asarray(p)
    x,y = p[:,0],p[:,1]
    hit = np.zeros(len(p),dtype=bool)
    for a,b in zip(ring,np.roll(ring,-1,axis=0)):
        if abs(b[1]-a[1]) < 1e-15:
            continue
        hit ^= ((a[1]>y)!=(b[1]>y)) & (x < (b[0]-a[0])*(y-a[1])/(b[1]-a[1])+a[0])
    return hit


def inside_or_on(points2d, ring, tolerance=1e-7):
    """Point-in-polygon classification that includes sampled contour points."""
    p=np.asarray(points2d,float)
    hit=inside(p,ring)
    if tolerance<=0 or np.all(hit): return hit
    distance,_=closest_boundary(p[~hit],ring)
    hit[~hit]=distance<=tolerance
    return hit


def clean_hairpins(a, diagonal):
    a = a.copy()
    for _ in range(8):
        best = None
        for i in range(len(a)-3):
            arc = 0
            for j in range(i+1,min(i+42,len(a))):
                arc += np.linalg.norm(a[j]-a[j-1])
                if arc>diagonal*.23:
                    break
                chord = np.linalg.norm(a[j]-a[i])
                if j-i>=3 and chord<diagonal*.035 and arc>max(chord*2.7,diagonal*.045):
                    if best is None or arc-chord>best[0]:
                        best = (arc-chord,i,j)
        if best is None:
            break
        _,i,j = best
        a = np.vstack([a[:i+1],a[j:]])
    return a


def smooth_ring(a, tol, count=320):
    a = clean_hairpins(a,np.linalg.norm(np.ptp(a,axis=0)))
    closed = np.vstack([a,a[0]])
    tck,_ = splprep(closed.T,s=len(a)*tol**2,per=True,k=min(3,len(a)-1))
    p = np.column_stack(splev(np.linspace(0,1,count,endpoint=False),tck))
    if area(p)<0:
        p = p[::-1]
    return p


def chaikin_ring(a, iterations=2):
    """Corner cutting that cannot overshoot outside the source contour hull."""
    a=clean_hairpins(a,np.linalg.norm(np.ptp(a,axis=0)))
    for _ in range(iterations):
        b=np.roll(a,-1,axis=0)
        a=np.vstack([.75*a+.25*b,.25*a+.75*b]).reshape(2,-1,2).transpose(1,0,2).reshape(-1,2)
    if area(a)<0: a=a[::-1]
    return a


def resample_ring(a, spacing):
    """Dense contour samples used as feature Steiner points."""
    result=[]
    for p,q in zip(a,np.roll(a,-1,axis=0)):
        count=max(1,int(math.ceil(np.linalg.norm(q-p)/spacing)))
        result.extend(p+(q-p)*t/count for t in range(count))
    return np.asarray(result)


def rgb(code):
    return np.array([int(code[i:i+2],16)/255 for i in (1,3,5)])


class Mesh:
    def __init__(self):
        self.v=[]; self.n=[]; self.c=[]; self.f=[]

    def add(self,v,n,c,f):
        v=np.asarray(v); n=np.broadcast_to(n,v.shape); c=np.broadcast_to(c,v.shape)
        offset=len(self.v)
        self.v.extend(v); self.n.extend(n); self.c.extend(c)
        self.f.extend(np.asarray(f,dtype=int)+offset)
    
    def floor(self,xy,z,faces,colors):
        """Append the single solved floor surface with area-weighted vertex normals."""
        vertices=np.column_stack([xy,z])
        faces=np.asarray(faces,dtype=np.int32).copy()
        tri=vertices[faces]
        cross=np.cross(tri[:,1]-tri[:,0],tri[:,2]-tri[:,0])
        flip=cross[:,2]<0
        faces[flip,1],faces[flip,2]=faces[flip,2].copy(),faces[flip,1].copy()
        tri=vertices[faces]
        cross=np.cross(tri[:,1]-tri[:,0],tri[:,2]-tri[:,0])
        normals=np.zeros_like(vertices)
        for corner in range(3):
            np.add.at(normals,faces[:,corner],cross)
        normals=unit(normals)
        self.add(vertices,normals,colors,faces)
        return vertices,faces,normals
    
    def band(self,a,b,color,normals=None,mask=None):
        # Two matching closed rings. Smooth normals are supplied for curved walls.
        a,b=np.asarray(a),np.asarray(b)
        count=len(a)
        if mask is None: mask=np.ones(count,bool)
        for i in range(count):
            if not mask[i]: continue
            j=(i+1)%count
            v=np.array([a[i],a[j],b[j],b[i]])
            if normals is None:
                n=unit(np.cross(v[1]-v[0],v[2]-v[0]))
            else:
                n=np.array([normals[i],normals[j],normals[j],normals[i]])
            self.add(v,n,rgb(color),[[0,1,2],[0,2,3]])
    
    def result(self):
        return {'vertices':np.asarray(self.v),'normals':np.asarray(self.n),'colors':np.asarray(self.c),'faces':np.asarray(self.f)}


def outward(ring):
    tangent=np.roll(ring,-1,axis=0)-np.roll(ring,1,axis=0)
    return unit(np.column_stack([tangent[:,1],-tangent[:,0],np.zeros(len(ring))]))


def lift(ring,z):
    return np.column_stack([ring,np.broadcast_to(z,len(ring))])


def closest_boundary(query, ring):
    """Distance and closest point on a closed polygon boundary."""
    query=np.asarray(query,float)
    best_d2=np.full(len(query),np.inf)
    closest=np.zeros_like(query)
    for a,b in zip(ring,np.roll(ring,-1,axis=0)):
        edge=b-a
        den=float(edge@edge)
        if den<1e-15: continue
        t=np.clip(((query-a)@edge)/den,0,1)
        q=a+t[:,None]*edge
        d2=np.sum((query-q)**2,axis=1)
        use=d2<best_d2
        best_d2[use]=d2[use]
        closest[use]=q[use]
    return np.sqrt(best_d2),closest


def triangulate_floor(outer, feature_rings, spacing):
    """Create one sampled triangulation over the whole outer polygon.

    Region contours are inserted as dense Steiner samples in this same mesh.
    Triangles whose vertices, edge midpoints, or centroid leave the outer
    polygon are discarded, which prevents concave-boundary triangles escaping
    the pool footprint.
    """
    lo,hi=outer.min(0),outer.max(0)
    xx,yy=np.meshgrid(np.arange(lo[0]+spacing*.5,hi[0],spacing),
                      np.arange(lo[1]+spacing*.5,hi[1],spacing))
    grid=np.column_stack([xx.ravel(),yy.ravel()])
    grid=grid[inside(grid,outer)]
    boundary_samples=[resample_ring(outer,spacing)]
    boundary_samples.extend(resample_ring(r,spacing) for r in feature_rings)
    boundary_stack=np.vstack(boundary_samples)
    # Avoid tiny sliver triangles where a regular Steiner point nearly sits on
    # a sampled contour vertex. The contour sample is retained and the nearby
    # interior grid point is omitted; the global mesh remains connected.
    if len(grid):
        near_boundary=cKDTree(boundary_stack).query(grid,k=1)[0] < spacing*.24
        grid=grid[~near_boundary]
    points2d=np.unique(np.round(np.vstack([grid,*boundary_samples]),9),axis=0)
    if len(points2d)<3: raise ValueError('Not enough points to triangulate pool floor')
    triangulation=Delaunay(points2d)
    faces=triangulation.simplices
    vertex_inside=inside_or_on(points2d,outer,max(spacing*1e-5,1e-8))
    a=points2d[faces[:,0]]; b=points2d[faces[:,1]]; c=points2d[faces[:,2]]
    probes=[(a+b+c)/3,(a+b)/2,(b+c)/2,(c+a)/2]
    keep=np.all(vertex_inside[faces],axis=1)
    for probe in probes:
        keep &= inside_or_on(probe,outer,max(spacing*1e-5,1e-8))
    faces=faces[keep]
    if len(faces)==0: raise ValueError('Pool outline produced no interior triangles')
    # Drop numerical slivers before building the sparse smoothness system.
    tri=points2d[faces]
    twice_area=np.abs(np.cross(tri[:,1]-tri[:,0],tri[:,2]-tri[:,0]))
    good=twice_area>spacing*spacing*1e-7
    faces=faces[good]
    used=np.unique(faces)
    remap=np.full(len(points2d),-1,dtype=np.int64)
    remap[used]=np.arange(len(used))
    return points2d[used],remap[faces]


def mesh_laplacian(points2d, faces, spacing):
    """Symmetric graph Laplacian on the one floor mesh."""
    e=np.vstack([faces[:,[0,1]],faces[:,[1,2]],faces[:,[2,0]]])
    e=np.unique(np.sort(e,axis=1),axis=0)
    length=np.linalg.norm(points2d[e[:,0]]-points2d[e[:,1]],axis=1)
    weight=spacing/np.maximum(length,spacing*1e-6)
    n=len(points2d)
    rows=np.r_[e[:,0],e[:,1]]; cols=np.r_[e[:,1],e[:,0]]
    vals=np.r_[weight,weight]
    W=sparse.csr_matrix((vals,(rows,cols)),shape=(n,n))
    return sparse.diags(np.asarray(W.sum(axis=1)).ravel())-W


def slope_parameter(query, shallow, deep):
    """Map a ramp to 0 at its shallow boundary and 1 at its deep boundary."""
    query=np.asarray(query,float)
    shallow_distance,_=closest_boundary(query,shallow)
    deep_distance,_=closest_boundary(query,deep)
    denominator=shallow_distance+deep_distance
    return np.divide(
        shallow_distance,denominator,
        out=np.full(len(query),.5,float),where=denominator>1e-12)


def solve_height_field(points2d, faces, outer, shallows, slope_specs, deep,
                       drop, spacing,
                       lambda_laplacian=.1, lambda_biharmonic=1.0):
    """Solve one globally smooth height field with exact region constraints.

    The objective combines first-order graph smoothness and a biharmonic term:
      E = lambda_laplacian * z.T L z + lambda_biharmonic * ||L z||^2
    Outer and shallow vertices are fixed at 0, deep vertices at -drop, and
    every slope region interpolates between its matched shallow boundary and
    the shared deep boundary. All remaining vertices are solved together from
    the sparse quadratic system.
    """
    p=np.asarray(points2d,float)
    boundary_tol=max(spacing*1e-5,1e-8)
    on_outer=closest_boundary(p,outer)[0]<=boundary_tol
    in_shallow=np.zeros(len(p),dtype=bool)
    for shallow in shallows:
        in_shallow |= inside_or_on(p,shallow,boundary_tol)
    in_deep=inside_or_on(p,deep,boundary_tol)
    # Priority matches the design: shallow, each slope, deep, then outer edge.
    # Shared boundaries agree in valid input (t=0 or t=1), while deep and outer
    # remain authoritative if noisy raster contours overlap by a tiny amount.
    fixed=np.zeros(len(p),dtype=bool)
    z=np.full(len(p),np.nan,float)
    region=np.full(len(p),'unknown',dtype=object)
    z[in_shallow]=0; fixed[in_shallow]=True; region[in_shallow]='shallow'
    slope_overlap=np.zeros(len(p),dtype=np.int16)
    for index,spec in enumerate(slope_specs):
        in_slope=inside_or_on(p,spec['ring'],boundary_tol)
        slope_overlap += in_slope
        t=slope_parameter(
            p[in_slope],shallows[spec['matched_shallow_index']],deep)
        z[in_slope]=-drop*t
        fixed[in_slope]=True
        region[in_slope]=f'slope[{index}]'
    z[in_deep]=-drop; fixed[in_deep]=True; region[in_deep]='deep'
    z[on_outer]=0; fixed[on_outer]=True; region[on_outer]='outer'
    unknown=~fixed
    if not np.any(fixed): raise ValueError('No fixed height constraints were found')
    L=mesh_laplacian(p,faces,spacing)
    A=lambda_laplacian*L + lambda_biharmonic*(L.T@L)
    # Tiny ridge term makes nearly isolated Steiner vertices numerically safe.
    A=A+sparse.eye(len(p),format='csr')*1e-10
    ui=np.flatnonzero(unknown); fi=np.flatnonzero(fixed)
    solver_iterations=0
    active_bounds=0
    projected_gradient=0.0
    if len(ui):
        Auu=A[ui][:,ui].tocsc()
        rhs=-(A[ui][:,fi]@z[fi])
        rhs=np.asarray(rhs).ravel()
        initial=spsolve(Auu,rhs)
        if not np.isfinite(initial).all():
            raise ValueError('Global height solver returned non-finite values')
        # Biharmonic interpolation can overshoot between constraints. Solve the
        # same convex quadratic with physical depth bounds instead of clipping
        # the unconstrained result afterward (which would create sharp rims).
        initial=np.clip(initial,-drop,0)
        def objective(x):
            return .5*float(x@(Auu@x))-float(rhs@x)
        def gradient(x):
            return np.asarray(Auu@x-rhs).ravel()
        bounded=minimize(objective,initial,jac=gradient,method='L-BFGS-B',
                         bounds=[(-drop,0.0)]*len(ui),
                         options={'maxiter':2000,'ftol':1e-15,'gtol':1e-7,'maxls':40})
        if not np.isfinite(bounded.x).all():
            raise ValueError('Bounded global height solver returned non-finite values')
        z[ui]=bounded.x
        solver_iterations=int(bounded.nit)
        active_bounds=int(np.count_nonzero((bounded.x<=-drop+1e-6)|(bounded.x>=-1e-6)))
        pg=bounded.x-np.clip(bounded.x-bounded.jac,-drop,0.0)
        projected_gradient=float(np.max(np.abs(pg))) if len(pg) else 0.0
        if not bounded.success:
            raise ValueError(f'Bounded global height solver did not converge: {bounded.message}')
    return z,region,{
        'fixed_vertices':int(np.count_nonzero(fixed)),
        'unknown_vertices':int(len(ui)),
        'active_bound_vertices':active_bounds,
        'iterations':solver_iterations,
        'max_gradient_residual':projected_gradient,
        'objective':float(bounded.fun) if len(ui) else 0.0,
        'lambda_laplacian':lambda_laplacian,
        'lambda_biharmonic':lambda_biharmonic,
        'overlapping_slope_vertices':int(np.count_nonzero(slope_overlap>1)),
    }


def floor_quality(points2d, faces, z, region, outer, slope_specs, drop):
    """Small deterministic acceptance report for the generated floor mesh."""
    tri=points2d[faces]
    cross=np.cross(tri[:,1]-tri[:,0],tri[:,2]-tri[:,0])
    twice_area=np.abs(cross)
    unique_faces=np.unique(np.sort(faces,axis=1),axis=0)
    face_edges=np.vstack([faces[:,[0,1]],faces[:,[1,2]],faces[:,[2,0]]])
    face_edges=np.sort(face_edges,axis=1)
    edges,edge_counts=np.unique(face_edges,axis=0,return_counts=True)
    graph=sparse.csr_matrix((np.ones(2*len(edges)),
        (np.r_[edges[:,0],edges[:,1]],np.r_[edges[:,1],edges[:,0]])),
        shape=(len(points2d),len(points2d)))
    components,_=connected_components(graph,directed=False)
    max_residual={}
    for name,target in [('outer',0.0),('shallow',0.0),('deep',-drop)]:
        m=region==name
        if not np.any(m):
            max_residual[name]=None
        else:
            max_residual[name]=float(np.max(np.abs(z[m]-target)))
    slope_residuals=[]
    for index,spec in enumerate(slope_specs):
        m=region==f'slope[{index}]'
        target=-drop*slope_parameter(
            points2d[m],spec['shallow_ring'],spec['deep_ring'])
        slope_residuals.append(
            float(np.max(np.abs(z[m]-target))) if np.any(m) else None)
    valid_slope_residuals=[value for value in slope_residuals if value is not None]
    max_residual['slope']=max(valid_slope_residuals) if valid_slope_residuals else None
    max_residual['slope_regions']=slope_residuals
    vertices3=np.column_stack([points2d,z])
    xyz=vertices3[faces]
    face_normals=unit(np.cross(xyz[:,1]-xyz[:,0],xyz[:,2]-xyz[:,0]))
    ef=np.concatenate([faces[:,[0,1]],faces[:,[1,2]],faces[:,[2,0]]])
    ef=np.sort(ef,axis=1)
    fi=np.tile(np.arange(len(faces)),3)
    order=np.lexsort((ef[:,1],ef[:,0]))
    ef=ef[order]; fi=fi[order]
    same=(ef[1:,0]==ef[:-1,0])&(ef[1:,1]==ef[:-1,1])
    positions=np.flatnonzero(same)
    normal_angles=[]
    for k in positions:
        if k>0 and np.array_equal(ef[k],ef[k-1]): continue
        f0=fi[k]; f1=fi[k+1]
        normal_angles.append(math.degrees(math.acos(float(np.clip(face_normals[f0]@face_normals[f1],-1,1)))))
    normal_angles=np.asarray(normal_angles)
    slope_centers=points2d[faces].mean(axis=1)
    slope_quality=[]
    total_slope_triangles=0
    for index,spec in enumerate(slope_specs):
        slope_inside=inside(slope_centers,spec['ring'])
        actual=[]
        for ids in faces[slope_inside]:
            xy=points2d[ids]; zz=z[ids]
            mat=np.column_stack([xy[1]-xy[0],xy[2]-xy[0]])
            if abs(np.linalg.det(mat))<1e-12: continue
            grad=np.linalg.solve(mat.T,np.array([zz[1]-zz[0],zz[2]-zz[0]]))
            actual.append(math.degrees(math.atan(np.linalg.norm(grad))))
        actual=np.asarray(actual)
        total_slope_triangles+=len(actual)
        slope_quality.append({
            'index':index,
            'requested':float(spec['angle']),
            'fixed_drop_and_run':float(math.degrees(math.atan2(drop,spec['run']))),
            'mesh_mean':float(np.mean(actual)) if len(actual) else None,
            'mesh_p95':float(np.percentile(actual,95)) if len(actual) else None,
            'triangle_count':int(len(actual)),
        })
    mesh_area=float(np.sum(twice_area)*.5)
    return {
        'vertices':int(len(points2d)),
        'triangles':int(len(faces)),
        'duplicate_triangles':int(len(faces)-len(unique_faces)),
        'zero_area_triangles':int(np.count_nonzero(twice_area<1e-12)),
        'boundary_edges':int(np.count_nonzero(edge_counts==1)),
        'nonmanifold_edges':int(np.count_nonzero(edge_counts>2)),
        'connected_components':int(components),
        'floor_area_coverage_ratio':float(mesh_area/abs(area(outer))),
        'height_range':[float(np.min(z)),float(np.max(z))],
        'max_constraint_error_m':max_residual,
        'adjacent_face_normal_angle_degrees':{
            'mean':float(np.mean(normal_angles)) if len(normal_angles) else None,
            'p95':float(np.percentile(normal_angles,95)) if len(normal_angles) else None,
            'max':float(np.max(normal_angles)) if len(normal_angles) else None,
        },
        'slope_triangle_count':int(total_slope_triangles),
        'slope_angle_degrees':slope_quality[0] if len(slope_quality)==1 else {
            'per_region':slope_quality,
        },
    }


def flat_floor_quality(points2d, faces, z, outer, depth):
    """Acceptance report for the single-contour, constant-depth preset."""
    tri=points2d[faces]
    twice_area=np.abs(np.cross(tri[:,1]-tri[:,0],tri[:,2]-tri[:,0]))
    unique_faces=np.unique(np.sort(faces,axis=1),axis=0)
    face_edges=np.vstack([faces[:,[0,1]],faces[:,[1,2]],faces[:,[2,0]]])
    face_edges=np.sort(face_edges,axis=1)
    edges,edge_counts=np.unique(face_edges,axis=0,return_counts=True)
    graph=sparse.csr_matrix((np.ones(2*len(edges)),
        (np.r_[edges[:,0],edges[:,1]],np.r_[edges[:,1],edges[:,0]])),
        shape=(len(points2d),len(points2d)))
    components,_=connected_components(graph,directed=False)
    mesh_area=float(np.sum(twice_area)*.5)
    return {
        'vertices':int(len(points2d)),
        'triangles':int(len(faces)),
        'duplicate_triangles':int(len(faces)-len(unique_faces)),
        'zero_area_triangles':int(np.count_nonzero(twice_area<1e-12)),
        'boundary_edges':int(np.count_nonzero(edge_counts==1)),
        'nonmanifold_edges':int(np.count_nonzero(edge_counts>2)),
        'connected_components':int(components),
        'floor_area_coverage_ratio':float(mesh_area/abs(area(outer))),
        'height_range':[float(np.min(z)),float(np.max(z))],
        'max_constraint_error_m':{
            'flat_deep':float(np.max(np.abs(z+depth))),
        },
        'adjacent_face_normal_angle_degrees':{
            'mean':0.0,
            'p95':0.0,
            'max':0.0,
        },
        'slope_triangle_count':0,
        'slope_angle_degrees':{
            'requested':None,
            'fixed_drop_and_run':None,
            'mesh_mean':None,
            'mesh_p95':None,
        },
    }


def add_pool_shell(mesh,outer,outer_floor,opt,boundary_mask=None):
    """Append cut-away walls and coping around an outer contour."""
    n=outward(outer)
    outer_shell=outer+n[:,:2]*opt.wall_thickness
    outer_floor=np.broadcast_to(np.asarray(outer_floor,float),len(outer))
    if boundary_mask is None:
        boundary_mask=np.ones(len(outer),dtype=bool)
    else:
        boundary_mask=np.asarray(boundary_mask,dtype=bool)
        if boundary_mask.shape!=(len(outer),):
            raise ValueError('Pool shell boundary mask does not match its contour')
    az=math.radians(opt.azimuth)
    near=np.array([math.sin(az),-math.cos(az)])
    depths=outer@near
    threshold=np.quantile(depths,opt.wall_fraction)
    keep=((depths+np.roll(depths,-1))/2<=threshold)&boundary_mask
    cutaway=(~keep)&boundary_mask
    wall_top=opt.wall_height
    mesh.band(lift(outer,outer_floor),lift(outer,wall_top),'#2da6dc',-n,keep)
    mesh.band(lift(outer_shell,outer_floor-.12),lift(outer_shell,wall_top),'#35a1d6',n,keep)
    # Actual white coping strip, three faces, instead of thick screen-space lines.
    coping_top=wall_top+opt.coping_height
    mesh.band(lift(outer,coping_top),lift(outer_shell,coping_top),'#f9fcff',np.tile([0,0,1],(len(outer),1)),keep)
    mesh.band(lift(outer,wall_top),lift(outer,coping_top),'#e4edf7',-n,keep)
    mesh.band(lift(outer_shell,wall_top),lift(outer_shell,coping_top),'#f2f7fc',n,keep)
    # White section baseline for the cut-away shell follows the local floor.
    mesh.band(lift(outer,outer_floor-.055),lift(outer_shell,outer_floor-.055),'#f7fbff',np.tile([0,0,1],(len(outer),1)),cutaway)
    mesh.band(lift(outer_shell,outer_floor-.12),lift(outer_shell,outer_floor-.055),'#d9e7f3',n,cutaway)
    for i in range(len(outer)):
        if not (boundary_mask[i] and boundary_mask[(i-1)%len(outer)]):
            continue
        if keep[i] == keep[(i-1)%len(outer)]: continue
        a,b=outer[i],outer_shell[i]
        bottom=float(outer_floor[i]-.15)
        v=[[*a,bottom],[*b,bottom],[*b,coping_top],[*a,coping_top]]
        cap_normal=unit(np.cross(np.subtract(v[1],v[0]),np.subtract(v[2],v[0])))
        mesh.add(v,cap_normal,rgb('#eef5fd'),[[0,1,2],[0,2,3]])


def build_flat_pool(raw,opt,source_name):
    """Build a simple flat pool from one outer/bottom contour."""
    diag=np.linalg.norm(np.ptp(raw,axis=0))
    cleaned_outer=clean_hairpins(raw,diag)
    if area(cleaned_outer)<0: cleaned_outer=cleaned_outer[::-1]
    outer=smooth_ring(cleaned_outer,diag*opt.smooth,360) if opt.smooth>0 else cleaned_outer
    if self_intersections(outer):
        raise ValueError(f'{source_name} self-intersects after cleaning')
    depth=.6 if opt.deep_depth is None else opt.deep_depth
    mesh=Mesh()
    floor_xy,floor_faces=triangulate_floor(outer,[],opt.mesh_resolution)
    floor_z=np.full(len(floor_xy),-depth,float)
    floor_colors=np.broadcast_to(rgb('#309dce'),(len(floor_xy),3)).copy()
    floor_vertices,floor_face_indices,floor_normals=mesh.floor(
        floor_xy,floor_z,floor_faces,floor_colors)
    floor_mesh={'vertices':floor_vertices,'faces':floor_face_indices,
                'normals':floor_normals,'colors':floor_colors}
    quality=flat_floor_quality(floor_xy,floor_faces,floor_z,outer,depth)
    add_pool_shell(mesh,outer,-depth,opt)
    warnings=[]
    if quality['connected_components']!=1:
        warnings.append(f"Floor mesh has {quality['connected_components']} connected components; expected one.")
    if quality['duplicate_triangles'] or quality['zero_area_triangles'] or quality['nonmanifold_edges']:
        warnings.append('Floor mesh contains duplicate, zero-area, or nonmanifold geometry.')
    if not .97<=quality['floor_area_coverage_ratio']<=1.03:
        warnings.append(f"Triangulated floor area coverage is {quality['floor_area_coverage_ratio']:.3f}; expected approximately 1.0.")
    report={
        'scene_mode':'flat-deep',
        'input_contour_source':source_name,
        'input_contour_bounds':{'min':raw.min(0).tolist(),'max':raw.max(0).tolist()},
        'coordinate_unit':'not declared in JSON; assumed metres unless overridden by caller convention',
        'deep_drop':depth,
        'mesh_resolution':opt.mesh_resolution,
        'depth_mode':'fixed-drop',
        'height_solver':{
            'mode':'constant-depth',
            'fixed_vertices':int(len(floor_xy)),
            'unknown_vertices':0,
            'iterations':0,
            'objective':0.0,
        },
        'geometry_validation':quality,
        'domain_clip':{'contour_points_inside_outer_fraction':1.0},
        'warnings':warnings,
        'assumptions':[
            f'No shallow or slope regions were supplied; {source_name} is used as the pool outline.',
            'The entire floor is flat at z=-deep_drop.',
            'Walls rise from the flat floor boundary to wall_height.',
            'Near walls are removed for cutaway viewing.',
        ],
        'model':'single-contour constant-depth floor mesh; orthographic software rasterization; no source image',
        'normalized_geometry':{'outer':outer.tolist(),'flat_floor':outer.tolist()},
    }
    geometry=mesh.result()
    geometry['feature_lines']=[]
    return geometry,report,floor_mesh


def shared_boundary_mask(ring,other,tolerance):
    """Identify ring segments that form a quantized shared platform edge."""
    midpoints=(ring+np.roll(ring,-1,axis=0))*.5
    return closest_boundary(midpoints,other)[0]<=tolerance


def add_step_transition(mesh,high,low,shared,depth,color='#258fbd'):
    """Add the vertical riser and close the tiny gap between adjacent contours."""
    mesh.band(lift(high,-depth),lift(high,0.0),color,mask=shared)
    for i,use in enumerate(shared):
        if not use: continue
        j=(i+1)%len(high)
        edge=np.array([high[i],high[j]])
        _,low_edge=closest_boundary(edge,low)
        v=np.array([
            [*edge[0],-depth],[*edge[1],-depth],
            [*low_edge[1],-depth],[*low_edge[0],-depth],
        ])
        mesh.add(v,[0,0,1],rgb('#309dce'),[[0,1,2],[0,2,3]])


def build_split_level_pool(shallow_raw,deep_raw,opt,data_type):
    """Build two flat adjacent platforms with no interpolated slope."""
    prepared=[]
    for name,raw in [('shallowArea[0].contour',shallow_raw),
                     ('deepArea.contour',deep_raw)]:
        diag=np.linalg.norm(np.ptp(raw,axis=0))
        ring=clean_hairpins(raw,diag)
        if area(ring)<0: ring=ring[::-1]
        # Do not spline adjacent platform contours independently: even a small
        # displacement opens their quantized shared edge and creates false
        # interior pool walls. Preserve the cleaned source vertices here.
        if self_intersections(ring):
            raise ValueError(f'{name} self-intersects after cleaning')
        prepared.append(ring)
    shallow,deep=prepared
    combined=np.vstack([shallow,deep])
    diagonal=np.linalg.norm(np.ptp(combined,axis=0))
    contact_tolerance=max(opt.mesh_resolution*2.5,diagonal*.02,1e-4)
    shallow_shared=shared_boundary_mask(shallow,deep,contact_tolerance)
    deep_shared=shared_boundary_mask(deep,shallow,contact_tolerance)
    shallow_shared_length=float(np.sum(
        np.linalg.norm(np.roll(shallow,-1,axis=0)-shallow,axis=1)[shallow_shared]))
    deep_shared_length=float(np.sum(
        np.linalg.norm(np.roll(deep,-1,axis=0)-deep,axis=1)[deep_shared]))
    if shallow_shared_length<opt.mesh_resolution or deep_shared_length<opt.mesh_resolution:
        raise ValueError('Shallow and deep contours do not share a measurable step boundary')

    depth=opt.deep_depth
    mesh=Mesh()
    floor_parts=[]
    quality_parts=[]
    for ring,z,color in [(shallow,0.0,'#bfe8f8'),(deep,-depth,'#309dce')]:
        xy,faces=triangulate_floor(ring,[],opt.mesh_resolution)
        zz=np.full(len(xy),z,float)
        colors=np.broadcast_to(rgb(color),(len(xy),3)).copy()
        vertices,local_faces,normals=mesh.floor(xy,zz,faces,colors)
        floor_parts.append((vertices,local_faces,normals,colors))
        quality_parts.append(flat_floor_quality(xy,faces,zz,ring,-z))
    
    add_step_transition(mesh,shallow,deep,shallow_shared,depth)
    add_pool_shell(mesh,shallow,0.0,opt,~shallow_shared)
    add_pool_shell(mesh,deep,-depth,opt,~deep_shared)
    
    floor_vertices=[]; floor_faces=[]; floor_normals=[]; floor_colors=[]
    offset=0
    for vertices,faces,normals,colors in floor_parts:
        floor_vertices.append(vertices)
        floor_faces.append(faces+offset)
        floor_normals.append(normals)
        floor_colors.append(colors)
        offset+=len(vertices)
    floor_mesh={
        'vertices':np.vstack(floor_vertices),
        'faces':np.vstack(floor_faces),
        'normals':np.vstack(floor_normals),
        'colors':np.vstack(floor_colors),
    }
    coverage=float(np.average(
        [q['floor_area_coverage_ratio'] for q in quality_parts],
        weights=[abs(area(shallow)),abs(area(deep))]))
    quality={
        'vertices':int(sum(q['vertices'] for q in quality_parts)),
        'triangles':int(sum(q['triangles'] for q in quality_parts)),
        'duplicate_triangles':int(sum(q['duplicate_triangles'] for q in quality_parts)),
        'zero_area_triangles':int(sum(q['zero_area_triangles'] for q in quality_parts)),
        'nonmanifold_edges':int(sum(q['nonmanifold_edges'] for q in quality_parts)),
        'connected_components':2,
        'expected_floor_components':2,
        'floor_area_coverage_ratio':coverage,
        'height_range':[-float(depth),0.0],
        'max_constraint_error_m':{'shallow':0.0,'deep':0.0},
        'step_height_m':float(depth),
        'shared_boundary_length_m':float((shallow_shared_length+deep_shared_length)*.5),
        'adjacent_face_normal_angle_degrees':{'mean':0.0,'p95':0.0,'max':0.0},
    }
    warnings=[]
    if quality['duplicate_triangles'] or quality['zero_area_triangles'] or quality['nonmanifold_edges']:
        warnings.append('Platform floors contain duplicate, zero-area, or nonmanifold geometry.')
    if not .97<=coverage<=1.03:
        warnings.append(f'Triangulated platform area coverage is {coverage:.3f}; expected approximately 1.0.')
    step_lines=[]
    for i,use in enumerate(shallow_shared):
        if use:
            j=(i+1)%len(shallow)
            step_lines.append(np.array([
                [*shallow[i],.004],[*shallow[j],.004],
            ]))
    geometry=mesh.result()
    geometry['feature_lines']=step_lines
    bounds=np.vstack([shallow_raw,deep_raw])
    report={
        'scene_mode':'split-level-flat',
        'input_type':data_type,
        'input_contour_bounds':{'min':bounds.min(0).tolist(),'max':bounds.max(0).tolist()},
        'coordinate_unit':'not declared in JSON; assumed metres unless overridden by caller convention',
        'deep_drop':float(depth),
        'mesh_resolution':opt.mesh_resolution,
        'depth_mode':'fixed-drop',
        'height_solver':{
            'mode':'two-constant-platforms',
            'fixed_vertices':quality['vertices'],
            'unknown_vertices':0,
            'iterations':0,
            'objective':0.0,
        },
        'geometry_validation':quality,
        'domain_contact':{
            'tolerance_m':float(contact_tolerance),
            'shallow_shared_length_m':shallow_shared_length,
            'deep_shared_length_m':deep_shared_length,
        },
        'warnings':warnings,
        'assumptions':[
            'No slope area was supplied; shallowArea[0] and deepArea are adjacent flat platforms.',
            'The shallow platform is fixed at z=0 and the deep platform at z=-deep_drop.',
            'A vertical riser connects the two platform contours along their shared boundary.',
            'Non-shared contour segments form the outer pool wall and coping.',
            'Spline smoothing is not applied to adjacent platforms because it would separate their shared edge.',
        ],
        'model':'two flat platform meshes plus a vertical step riser; orthographic software rasterization; no source image',
        'normalized_geometry':{
            'shallow_platform':shallow.tolist(),
            'deep_platform':deep.tolist(),
        },
    }
    return geometry,report,floor_mesh


def build(data,opt):
    d=data.get('body',{}).get('data', data.get('data',data))
    if not isinstance(d,dict):
        raise ValueError('JSON data must be an object')
    shape_data=d.get('shape',{})
    deep_data=d.get('deepArea',{})
    shape_contour=shape_data.get('contour') if isinstance(shape_data,dict) else None
    deep_contour=deep_data.get('contour') if isinstance(deep_data,dict) else None
    shallow_data=d.get('shallowArea',[])
    slopes=d.get('slopeAreas',[])
    data_type=d.get('type')
    # Simple exports contain only deepArea.contour. In that preset the one
    # contour is both the flat floor boundary and the pool wall boundary.
    if isinstance(shallow_data,list) and not shallow_data and isinstance(slopes,list) and not slopes:
        if isinstance(shape_contour,list) and shape_contour:
            raw=points(shape_contour,'shape.contour')
            return build_flat_pool(raw,opt,'shape.contour')
        if isinstance(deep_contour,list) and deep_contour:
            raw=points(deep_contour,'deepArea.contour')
            return build_flat_pool(raw,opt,'deepArea.contour')
        raise ValueError('Simple pool requires shape.contour or deepArea.contour')
    if (isinstance(shallow_data,list) and len(shallow_data)==1 and
            isinstance(slopes,list) and not slopes):
        shallow_raw=points(
            shallow_data[0].get('contour'),'shallowArea[0].contour')
        deep_raw=points(deep_contour,'deepArea.contour')
        return build_split_level_pool(shallow_raw,deep_raw,opt,data_type)
    raw=points(shape_contour,'shape.contour')
    diag=np.linalg.norm(np.ptp(raw,axis=0))
    cleaned_outer=clean_hairpins(raw,diag)
    if area(cleaned_outer)<0: cleaned_outer=cleaned_outer[::-1]
    outer=smooth_ring(cleaned_outer,diag*opt.smooth,360) if opt.smooth>0 else cleaned_outer
    if self_intersections(outer): raise ValueError('shape.contour self-intersects after cleaning')
    if (not isinstance(shallow_data,list) or not shallow_data or
            not isinstance(slopes,list) or not slopes):
        raise ValueError('Zoned pools require at least one shallowArea and one slopeAreas entry')
    shallows=[]
    for index,item in enumerate(shallow_data):
        if not isinstance(item,dict):
            raise ValueError(f'shallowArea[{index}] must be an object')
        shallow=points(item.get('contour'),f'shallowArea[{index}].contour')
        if self_intersections(shallow):
            raise ValueError(f'shallowArea[{index}].contour self-intersects')
        shallows.append(shallow)
    deep_raw=points(deep_contour,'deepArea.contour')
    deep=chaikin_ring(deep_raw,opt.feature_smooth)
    if self_intersections(deep): raise ValueError('deepArea.contour self-intersects')
    # Match each slope to its nearest shallow region. The deep region is shared,
    # but each ramp keeps its own contact points, direction, run and angle.
    slope_specs=[]
    for index,item in enumerate(slopes):
        if not isinstance(item,dict):
            raise ValueError(f'slopeAreas[{index}] must be an object')
        slope_raw=points(item.get('contour'),f'slopeAreas[{index}].contour')
        try: angle=float(item['angle'])
        except (KeyError,TypeError,ValueError):
            raise ValueError(f'slopeAreas[{index}].angle is required')
        if not math.isfinite(angle) or not 0<angle<75:
            raise ValueError(f'slopeAreas[{index}].angle must be between 0 and 75 degrees')
        slope=chaikin_ring(slope_raw,opt.feature_smooth)
        if self_intersections(slope):
            raise ValueError(f'slopeAreas[{index}].contour self-intersects')
        shallow_distances=[]
        shallow_matches=[]
        for shallow in shallows:
            distances,matches=closest_boundary(slope_raw,shallow)
            shallow_distances.append(distances)
            shallow_matches.append(matches)
        matched_shallow_index=int(np.argmin([
            float(np.min(distances)) for distances in shallow_distances]))
        slope_to_shallow=shallow_distances[matched_shallow_index]
        shallow_match=shallow_matches[matched_shallow_index]
        shallow_idx=int(np.argmin(slope_to_shallow))
        shallow_contact=.5*(slope_raw[shallow_idx]+shallow_match[shallow_idx])
        slope_to_deep,deep_match=closest_boundary(slope_raw,deep_raw)
        deep_idx=int(np.argmin(slope_to_deep))
        deep_contact=.5*(slope_raw[deep_idx]+deep_match[deep_idx])
        axis_vector=deep_contact-shallow_contact
        run=float(np.linalg.norm(axis_vector))
        if run<1e-6:
            raise ValueError(f'slopeAreas[{index}] has no measurable run')
        axis=axis_vector/run
        slope_specs.append({
            'index':index,
            'ring':slope,
            'raw':slope_raw,
            'angle':angle,
            'matched_shallow_index':matched_shallow_index,
            'shallow_ring':shallows[matched_shallow_index],
            'deep_ring':deep,
            'shallow_contact':shallow_contact,
            'deep_contact':deep_contact,
            'shallow_gap':float(slope_to_shallow[shallow_idx]),
            'deep_gap':float(slope_to_deep[deep_idx]),
            'axis':axis,
            'start':float(shallow_contact@axis),
            'run':run,
            'angle_drop':run*math.tan(math.radians(angle)),
        })
    use_json_angle=opt.use_json_angle
    # Multiple ramps meet one deep floor, so they must share one depth. When
    # angle-derived depths differ, the median is deterministic and robust to a
    # noisy contour; the mismatch is retained in the report and warnings.
    angle_drops=np.asarray([spec['angle_drop'] for spec in slope_specs])
    drop=float(np.median(angle_drops)) if use_json_angle else opt.deep_depth
    if not math.isfinite(drop) or drop<=0: raise ValueError('Deep drop must be positive')
    for spec in slope_specs:
        spec['actual_angle']=math.degrees(math.atan2(drop,spec['run']))
    region_rings=[
        *((f'shallow[{index}]',ring) for index,ring in enumerate(shallows)),
        *((f'slope[{index}]',spec['ring']) for index,spec in enumerate(slope_specs)),
        ('deep',deep),
    ]
    for name,r in region_rings:
        if np.mean(inside_or_on(r,outer,max(opt.mesh_resolution*.02,1e-7)))<.96:
            raise ValueError(f'{name} extends outside the smoothed pool; reduce --smooth or fix the input geometry')
    mesh=Mesh()
    feature_rings=[*shallows,*(spec['ring'] for spec in slope_specs),deep]
    floor_xy,floor_faces=triangulate_floor(outer,feature_rings,opt.mesh_resolution)
    floor_z,region,solver_report=solve_height_field(
        floor_xy,floor_faces,outer,shallows,slope_specs,deep,drop,
        opt.mesh_resolution,opt.lambda_laplacian,opt.lambda_biharmonic)
    ramp_mix=np.clip(-floor_z/drop,0,1)[:,None]
    floor_colors=rgb('#bfe8f8')*(1-ramp_mix)+rgb('#309dce')*ramp_mix
    floor_vertices,floor_face_indices,floor_normals=mesh.floor(floor_xy,floor_z,floor_faces,floor_colors)
    floor_mesh={'vertices':floor_vertices,'faces':floor_face_indices,
                'normals':floor_normals,'colors':floor_colors}
    # The same sampled region boundaries inserted in the floor mesh are used
    # for fine, slightly lifted render/OBJ guide lines. Nearest contour vertices
    # keep the lines on the solved continuous surface rather than flat 2D space.
    feature_lines=[]
    floor_tree=cKDTree(floor_xy)
    for ring in [*(spec['ring'] for spec in slope_specs),deep]:
        samples=resample_ring(ring,opt.mesh_resolution)
        _,nearest=floor_tree.query(samples,k=1)
        line=np.column_stack([samples,floor_z[nearest]+.004])
        feature_lines.append(np.vstack([line,line[:1]]))
    quality=floor_quality(
        floor_xy,floor_faces,floor_z,region,outer,slope_specs,drop)

    # The design contract fixes every outer-boundary floor vertex at z=0.
    add_pool_shell(mesh,outer,0.0,opt)
    warnings=[]
    for spec in slope_specs:
        index=spec['index']
        if spec['shallow_gap']>max(opt.mesh_resolution*.5,1e-4):
            warnings.append(
                f"slopeAreas[{index}] is separated from shallowArea[{spec['matched_shallow_index']}] "
                f"by {spec['shallow_gap']:.3f} m; the closest-point ramp anchor is used.")
        if spec['deep_gap']>max(opt.mesh_resolution*.5,1e-4):
            warnings.append(
                f"slopeAreas[{index}] is separated from deepArea by {spec['deep_gap']:.3f} m; "
                'the closest-point ramp anchor is used.')
        if abs(spec['actual_angle']-spec['angle'])>2:
            source='The common angle-derived depth' if use_json_angle else 'The fixed depth'
            warnings.append(
                f"{source} and slopeAreas[{index}] run imply {spec['actual_angle']:.2f} degrees, "
                f"not JSON angle {spec['angle']:.2f} degrees.")
    if use_json_angle and len(slope_specs)>1 and float(np.ptp(angle_drops))>max(drop*.05,.02):
        warnings.append(
            'Slope regions imply different deep depths from their JSON angles; '
            f'the shared deep floor uses their median ({drop:.3f} m).')
    if solver_report['overlapping_slope_vertices']:
        warnings.append(
            f"{solver_report['overlapping_slope_vertices']} mesh vertices are constrained by overlapping "
            'slope regions; later slopeAreas entries take precedence.')
    if quality['connected_components']!=1:
        warnings.append(f"Floor mesh has {quality['connected_components']} connected components; expected one.")
    if quality['duplicate_triangles'] or quality['zero_area_triangles'] or quality['nonmanifold_edges']:
        warnings.append('Floor mesh contains duplicate, zero-area, or nonmanifold geometry.')
    if not .97<=quality['floor_area_coverage_ratio']<=1.03:
        warnings.append(f"Triangulated floor area coverage is {quality['floor_area_coverage_ratio']:.3f}; expected approximately 1.0.")
    if solver_report['max_gradient_residual']>1e-4:
        warnings.append(f"Bounded height solver residual is {solver_report['max_gradient_residual']:.3g}; inspect solver convergence in the report.")
    if quality['adjacent_face_normal_angle_degrees']['max'] is not None and quality['adjacent_face_normal_angle_degrees']['max']>60:
        warnings.append(f"Maximum adjacent floor-face normal turn is {quality['adjacent_face_normal_angle_degrees']['max']:.1f} degrees; inspect the local region boundary or increase mesh resolution.")
    slope_region_reports=[]
    for spec in slope_specs:
        slope_region_reports.append({
            'index':spec['index'],
            'matched_shallow_index':spec['matched_shallow_index'],
            'run':spec['run'],
            'axis':spec['axis'].tolist(),
            'contacts':{
                'shallow_xy':spec['shallow_contact'].tolist(),
                'deep_xy':spec['deep_contact'].tolist(),
                'shallow_gap_m':spec['shallow_gap'],
                'deep_gap_m':spec['deep_gap'],
            },
            'input_angle_degrees':spec['angle'],
            'rendered_angle_degrees':spec['actual_angle'],
            'angle_derived_drop':spec['angle_drop'],
        })
    shallow_inside=[
        float(np.mean(inside_or_on(ring,outer,1e-7))) for ring in shallows]
    slope_inside=[
        float(np.mean(inside_or_on(spec['ring'],outer,1e-7))) for spec in slope_specs]
    report={
        'scene_mode':'zoned',
        'input_type':data_type,
        'input_contour_bounds':{'min':raw.min(0).tolist(),'max':raw.max(0).tolist()},
        'coordinate_unit':'not declared in JSON; assumed metres unless overridden by caller convention',
        'shallow_region_count':len(shallows),
        'slope_region_count':len(slope_specs),
        'slope_regions':slope_region_reports,
        'deep_drop':drop,'mesh_resolution':opt.mesh_resolution,
        'depth_mode':('json-angle-common-median' if len(slope_specs)>1 else 'json-angle') if use_json_angle else 'fixed-drop',
        'height_solver':solver_report,
        'geometry_validation':quality,
        'domain_clip':{
            'shallow_points_inside_outer_fraction':shallow_inside[0] if len(shallow_inside)==1 else shallow_inside,
            'slope_points_inside_outer_fraction':slope_inside[0] if len(slope_inside)==1 else slope_inside,
            'deep_points_inside_outer_fraction':float(np.mean(inside_or_on(deep,outer,1e-7))),
        },
        'warnings':warnings,
        'assumptions':['One triangulated floor spans the outer contour; all zone contours constrain the shared vertex heights.','Outer and shallow heights are fixed at z=0; the deep core is fixed at -deep_drop; each slope interpolates by relative distance between its matched shallow boundary and the shared deep boundary.','Every unconstrained vertex is solved in one global sparse first-order plus biharmonic smoothness system.','All ramps share one deep-floor elevation; fixed depth takes precedence unless --use-json-angle is selected.','Vertex normals are area-weighted averages over adjacent floor triangles.','Near walls are removed for cutaway viewing.'],
        'model':'one continuous height-field floor mesh over outer contour; orthographic software rasterization; no source image',
        'normalized_geometry':{
            'outer':outer.tolist(),
            'shallow_constraints':[ring.tolist() for ring in shallows],
            'slope_constraints':[spec['ring'].tolist() for spec in slope_specs],
            'deep_constraint':deep.tolist(),
        },
    }
    # Preserve the original report keys for single-ramp callers.
    if len(slope_specs)==1:
        spec=slope_specs[0]
        report.update({
            'slope_run':spec['run'],
            'slope_axis':spec['axis'].tolist(),
            'slope_contacts':slope_region_reports[0]['contacts'],
            'input_angle_degrees':spec['angle'],
            'rendered_angle_degrees':spec['actual_angle'],
        })
        report['normalized_geometry'].update({
            'shallow_constraint':shallows[0].tolist(),
            'slope_constraint':spec['ring'].tolist(),
        })
    geometry=mesh.result()
    geometry['feature_lines']=feature_lines
    return geometry,report,floor_mesh


def parse():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('input',type=Path,help='Pool JSON path')
    p.add_argument('-o','--output',type=Path,default=Path('pool-render.png'))
    p.add_argument('--width',type=int,default=1608)
    p.add_argument('--height',type=int,default=978)
    p.add_argument('--deep-depth',type=float,default=.6,help='Deep floor depression below shallow floor (default .6)')
    p.add_argument('--use-json-angle',action='store_true',help='Derive the shared depth from slope run and JSON angle (median for multiple slopes) instead of --deep-depth')
    p.add_argument('--mesh-resolution',type=float,default=.05,help='Global floor mesh spacing (default .05)')
    p.add_argument('--lambda-laplacian',type=float,default=.1,help='First-order graph smoothness weight')
    p.add_argument('--lambda-biharmonic',type=float,default=1.0,help='Second-order/biharmonic smoothness weight')
    p.add_argument('--smooth',type=float,default=0,help='Optional outer spline tolerance / diagonal; default preserves cleaned input')
    p.add_argument('--feature-smooth',type=int,default=0,choices=[0,1,2,3],help='Optional feature contour Chaikin iterations')
    p.add_argument('--azimuth',type=float,default=-12)
    p.add_argument('--elevation',type=float,default=29)
    p.add_argument('--wall-fraction',type=float,default=.48,help='Fraction of wall retained for the cutaway')
    p.add_argument('--wall-thickness',type=float,default=.10)
    p.add_argument('--wall-height',type=float,default=1.5)
    p.add_argument('--coping-height',type=float,default=.05)
    p.add_argument('--supersample',type=int,default=2,choices=[1,2,3])
    p.add_argument('--export-obj',type=Path,help='Optional editable 3D mesh export')
    p.add_argument('--heightmap',type=Path,help='Optional top-down floor-height heatmap PNG')
    p.add_argument('--top-view',type=Path,help='Optional orthographic top-view PNG')
    p.add_argument('--mesh-view',type=Path,
                   help='Optional fitted 3D structure overview PNG')
    p.add_argument('--mesh-view-dpi',type=int,default=150,
                   help='Mesh-view DPI (default 150)')
    args=p.parse_args()
    for k in ['deep_depth','mesh_resolution','lambda_laplacian','lambda_biharmonic','smooth','feature_smooth','azimuth','elevation','wall_fraction','wall_thickness','wall_height','coping_height']:
        if not math.isfinite(getattr(args,k)): p.error(f'{k} must be finite')
    if not (240<=args.width<=4096 and 200<=args.height<=4096): p.error('width/height must be between 240/200 and 4096')
    if not (0<=args.smooth<=.025 and 0<=args.feature_smooth<=3 and args.deep_depth>0 and args.mesh_resolution>0 and args.lambda_laplacian>=0 and args.lambda_biharmonic>0 and args.wall_thickness>0 and args.wall_height>0 and args.coping_height>0): p.error('invalid smoothing/depth/thickness/resolution/solver weights')
    if not (5<=args.elevation<=80 and .1<=args.wall_fraction<=.95): p.error('invalid elevation or wall-fraction')
    if args.output.suffix.lower()!='.png': p.error('output must end in .png')
    if args.heightmap and args.heightmap.suffix.lower()!='.png': p.error('heightmap output must end in .png')
    if args.top_view and args.top_view.suffix.lower()!='.png': p.error('top-view output must end in .png')
    if args.mesh_view and args.mesh_view.suffix.lower()!='.png': p.error('mesh-view output must end in .png')
    if args.export_obj and args.export_obj.suffix.lower()!='.obj': p.error('OBJ output must end in .obj')
    if not 50<=args.mesh_view_dpi<=600: p.error('mesh-view-dpi must be between 50 and 600')
    paths=[args.input,args.output]
    if args.heightmap: paths.append(args.heightmap)
    if args.top_view: paths.append(args.top_view)
    if args.mesh_view: paths.append(args.mesh_view)
    if args.export_obj: paths.append(args.export_obj)
    if len({p.resolve() for p in paths})!=len(paths): p.error('input and all output paths must be different')
    return args


def main():
    args=parse()
    try:
        text=args.input.read_text(encoding='utf-8-sig')
        data=json.loads(text)
    except (UnicodeDecodeError,json.JSONDecodeError) as e:
        raise ValueError('Input must be a plaintext UTF-8 JSON file; encrypted/wrapped exports must first be exported as plain JSON') from e
    print('Building smooth pool geometry...',flush=True)
    mesh,report,floor_mesh=build(data,args)
    if report['scene_mode']=='flat-deep':
        print(f"Flat pool; depth {report['deep_drop']:.3f}",flush=True)
    elif report['scene_mode']=='split-level-flat':
        print(f"Two-level flat pool; step {report['deep_drop']:.3f}",flush=True)
    else:
        slopes=report['slope_regions']
        if len(slopes)==1:
            print(f"Ramp {slopes[0]['run']:.3f}; drop {report['deep_drop']:.3f}; effective angle {slopes[0]['rendered_angle_degrees']:.2f} degrees",flush=True)
        else:
            runs=', '.join(f"{item['run']:.3f}" for item in slopes)
            angles=', '.join(f"{item['rendered_angle_degrees']:.2f}" for item in slopes)
            print(f"{len(slopes)} ramps; runs [{runs}]; drop {report['deep_drop']:.3f}; effective angles [{angles}] degrees",flush=True)
    for warning in report['warnings']: print(f'Warning: {warning}',flush=True)
    report['render']=render(mesh,args.output,width=args.width,height=args.height,azimuth=args.azimuth,elevation=args.elevation,supersample=args.supersample)
    if args.heightmap:
        report['heightmap']=render_heightmap(floor_mesh,args.heightmap,deep_depth=report['deep_drop'])
        report['heightmap']['path']=str(args.heightmap.resolve())
        report['heightmap']['sha256']=hashlib.sha256(args.heightmap.read_bytes()).hexdigest()
    if args.top_view:
        report['top_view']=render_top_view(
            floor_mesh,args.top_view,width=args.width,height=args.height,
            wall_thickness=args.wall_thickness,supersample=args.supersample)
        report['top_view']['path']=str(args.top_view.resolve())
        report['top_view']['sha256']=hashlib.sha256(args.top_view.read_bytes()).hexdigest()
    if args.mesh_view:
        mesh_view_faces=render_mesh_view(
            mesh,args.mesh_view,args.input.name,dpi=args.mesh_view_dpi)
        report['mesh_view']={
            'path':str(args.mesh_view.resolve()),
            'sha256':hashlib.sha256(args.mesh_view.read_bytes()).hexdigest(),
            'dpi':args.mesh_view_dpi,
            'rendered_faces':int(mesh_view_faces),
            'style':'fitted oblique 3D structure overview from visualize_pool.py',
        }
    report['input_sha256']=hashlib.sha256(args.input.read_bytes()).hexdigest()
    report['output_sha256']=hashlib.sha256(args.output.read_bytes()).hexdigest()
    report['parameters']={k:str(v) if isinstance(v,Path) else v for k,v in vars(args).items()}
    report_path=args.output.with_suffix('.report.json')
    report_path.write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
    if args.export_obj:
        args.export_obj.parent.mkdir(parents=True,exist_ok=True)
        with args.export_obj.open('w',encoding='utf-8') as f:
            f.write('# Pool mesh generated only from JSON; vertex colors RGB\n')
            for v,c in zip(mesh['vertices'],mesh['colors']): f.write('v '+' '.join(f'{x:.6f}' for x in [*v,*c])+'\n')
            line_ranges=[]
            next_index=len(mesh['vertices'])+1
            for line in mesh.get('feature_lines',[]):
                ring=line[:-1] if len(line)>1 and np.linalg.norm(line[0]-line[-1])<1e-8 else line
                indices=list(range(next_index,next_index+len(ring)))
                line_ranges.append(indices)
                next_index+=len(ring)
                for v in ring: f.write('v '+' '.join(f'{x:.6f}' for x in [*v,.075,.34,.48])+'\n')
            for n in mesh['normals']: f.write('vn '+' '.join(f'{x:.6f}' for x in n)+'\n')
            for face in mesh['faces']: f.write('f '+' '.join(f'{i+1}//{i+1}' for i in face)+'\n')
            for indices in line_ranges: f.write('l '+' '.join(map(str,indices+[indices[0]]))+'\n')
    print(f'PNG: {args.output.resolve()}')
    if args.top_view: print(f'Top view: {args.top_view.resolve()}')
    if args.mesh_view: print(f'Mesh view: {args.mesh_view.resolve()}')
    print(f'Report: {report_path.resolve()}')


if __name__=='__main__':
    try: main()
    except (ValueError,OSError,KeyError) as e:
        print(f'Error: {e}',file=sys.stderr)
        sys.exit(1)
